import type { Animated } from "react-native";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { VisuallyHiddenText } from "@/components/ui/visually-hidden";
import { DIFF_FILE_HEADER_HEIGHT } from "./file-header-presentation";

type CodeWidth = "codeLong" | "codeMedium" | "codeShort" | "codeWide" | "codeIndented";

const FILES: readonly { key: string; lines: readonly CodeWidth[] }[] = [
  {
    key: "diff-skeleton-file-0",
    lines: ["codeMedium", "codeLong", "codeIndented", "codeWide", "codeShort", "codeIndented"],
  },
  {
    key: "diff-skeleton-file-1",
    lines: ["codeWide", "codeIndented", "codeMedium", "codeShort"],
  },
];

function DiffSkeletonFile({
  pulse,
  lines,
}: {
  pulse: Animated.Value;
  lines: readonly CodeWidth[];
}) {
  return (
    <View>
      <View style={styles.fileHeader}>
        <SkeletonPulse pulse={pulse} style={styles.filePath} />
      </View>
      {lines.map((width, index) => (
        // The lines of one file never reorder.
        // eslint-disable-next-line react/no-array-index-key
        <View key={index} style={styles.line}>
          <View style={styles.gutter}>
            <SkeletonPulse pulse={pulse} style={styles.lineNumber} />
          </View>
          <SkeletonPulse pulse={pulse} style={styles[width]} />
        </View>
      ))}
    </View>
  );
}

/** A diff that has not arrived: file headers over numbered code lines, like the document. */
export function DiffSkeleton({ label, testID }: { label: string; testID?: string }) {
  const pulse = useSkeletonPulse();
  return (
    <View style={styles.container} aria-busy testID={testID}>
      <VisuallyHiddenText live>{label}</VisuallyHiddenText>
      {FILES.map((file) => (
        <DiffSkeletonFile key={file.key} pulse={pulse} lines={file.lines} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const code = {
    height: 8,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  } as const;
  return {
    container: {
      flex: 1,
      minHeight: 0,
      alignSelf: "stretch",
      overflow: "hidden",
    },
    fileHeader: {
      height: DIFF_FILE_HEADER_HEIGHT,
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: theme.spacing[3],
      borderBottomWidth: theme.borderWidth[1],
      borderBottomColor: theme.colors.border,
    },
    filePath: {
      width: "48%",
      height: 10,
      borderRadius: theme.borderRadius.sm,
      backgroundColor: theme.colors.surface2,
    },
    // One code line at the diff's line height.
    line: {
      height: Math.round(theme.fontSize.code * 1.5),
      flexDirection: "row",
      alignItems: "center",
    },
    gutter: {
      width: 44,
      alignItems: "flex-end",
      paddingRight: theme.spacing[2],
    },
    lineNumber: {
      width: 16,
      height: 8,
      borderRadius: theme.borderRadius.sm,
      backgroundColor: theme.colors.surface2,
    },
    codeLong: { ...code, width: "62%", marginLeft: theme.spacing[2] },
    codeMedium: { ...code, width: "40%", marginLeft: theme.spacing[2] },
    codeShort: { ...code, width: "22%", marginLeft: theme.spacing[2] },
    codeWide: { ...code, width: "52%", marginLeft: theme.spacing[2] },
    codeIndented: { ...code, width: "34%", marginLeft: theme.spacing[8] },
  };
});
