import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { VisuallyHiddenText } from "@/components/ui/visually-hidden";
import type { Theme } from "@/styles/theme";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const foregroundMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** What the loaded file will look like; leave it unset when that is not known. */
export type FilePanelLoadingShape = "source" | "markdown";

const MARKDOWN_PATH = /\.(md|mdx|markdown)$/i;
// Previews that are not lines of text keep the plain spinner.
const MEDIA_PATH =
  /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg|heic|pdf|mp4|mov|webm|mkv|mp3|wav|ogg|m4a|flac|zip|gz|tar|html?)$/i;

/** The loading shape for a file known only by its path. */
export function filePanelLoadingShape(path: string): FilePanelLoadingShape | undefined {
  if (MARKDOWN_PATH.test(path)) return "markdown";
  if (MEDIA_PATH.test(path)) return undefined;
  return "source";
}

const SOURCE_LINES = [
  "sourceMedium",
  "sourceLong",
  "sourceIndented",
  "sourceIndentedLong",
  "sourceIndented",
  "sourceShort",
  "sourceBlank",
  "sourceLong",
  "sourceIndentedLong",
  "sourceIndented",
  "sourceMedium",
  "sourceShort",
] as const;
const SOURCE_ROWS = SOURCE_LINES.map((line, index) => ({ key: `source-line-${index}`, line }));

const MARKDOWN_BLOCKS = [
  "markdownHeading",
  "markdownFull",
  "markdownWide",
  "markdownMedium",
  "markdownSubheading",
  "markdownFull",
  "markdownWide",
  "markdownShort",
] as const;
const MARKDOWN_ROWS = MARKDOWN_BLOCKS.map((block, index) => ({
  key: `markdown-block-${index}`,
  block,
}));

function SourceSkeleton() {
  const pulse = useSkeletonPulse();
  return (
    <View style={styles.source}>
      {SOURCE_ROWS.map(({ key, line }) => (
        <View key={key} style={styles.sourceLine}>
          <View style={styles.gutter}>
            <SkeletonPulse pulse={pulse} style={styles.lineNumber} />
          </View>
          {line === "sourceBlank" ? null : <SkeletonPulse pulse={pulse} style={styles[line]} />}
        </View>
      ))}
    </View>
  );
}

function MarkdownSkeleton() {
  const pulse = useSkeletonPulse();
  return (
    <View style={styles.markdownGutter}>
      <View style={styles.markdownFrame}>
        {MARKDOWN_ROWS.map(({ key, block }) => (
          <SkeletonPulse key={key} pulse={pulse} style={styles[block]} />
        ))}
      </View>
    </View>
  );
}

/**
 * The file tab's loading state. It covers the whole panel, so a panel can render beneath it. With
 * a `shape` it stands in for the file's text; without one it is the plain spinner.
 */
export function FilePanelLoading({ shape }: { shape?: FilePanelLoadingShape } = {}) {
  const { t } = useTranslation();
  if (shape) {
    return (
      <View style={styles.skeletonOverlay} aria-busy testID="file-preview-loading">
        <VisuallyHiddenText live>{t("panels.file.loading")}</VisuallyHiddenText>
        {shape === "markdown" ? <MarkdownSkeleton /> : <SourceSkeleton />}
      </View>
    );
  }
  return (
    <View style={styles.overlay} testID="file-preview-loading">
      <ThemedLoadingSpinner size="small" uniProps={foregroundMutedColorMapping} />
      <Text style={styles.text}>{t("panels.file.loading")}</Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const shape = {
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  } as const;
  const code = { ...shape, height: 8 } as const;
  const prose = { ...shape, height: 12, marginVertical: 5 } as const;
  return {
    overlay: {
      ...StyleSheet.absoluteFillObject,
      alignItems: "center",
      justifyContent: "center",
      gap: theme.spacing[3],
      padding: theme.spacing[4],
      backgroundColor: theme.colors.surface0,
    },
    skeletonOverlay: {
      ...StyleSheet.absoluteFillObject,
      overflow: "hidden",
      backgroundColor: theme.colors.surface0,
    },
    text: {
      marginTop: theme.spacing[2],
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.base,
    },
    source: {
      paddingTop: theme.spacing[2],
    },
    // One line at the editor's line height, with the line-number gutter.
    sourceLine: {
      height: Math.round(theme.fontSize.code * 1.5),
      flexDirection: "row",
      alignItems: "center",
    },
    gutter: {
      width: 44,
      alignItems: "flex-end",
      paddingRight: theme.spacing[2],
    },
    lineNumber: { ...code, width: 14 },
    sourceBlank: {},
    sourceShort: { ...code, width: "18%", marginLeft: theme.spacing[2] },
    sourceMedium: { ...code, width: "36%", marginLeft: theme.spacing[2] },
    sourceLong: { ...code, width: "58%", marginLeft: theme.spacing[2] },
    sourceIndented: { ...code, width: "30%", marginLeft: theme.spacing[8] },
    sourceIndentedLong: { ...code, width: "46%", marginLeft: theme.spacing[8] },
    // The Markdown preview's outer gutter and reading column.
    markdownGutter: {
      width: "100%",
      paddingHorizontal: {
        xs: theme.spacing[3],
        md: theme.spacing[4],
      },
      paddingVertical: theme.spacing[4],
    },
    markdownFrame: {
      width: "100%",
      maxWidth: theme.contentMaxWidth,
      alignSelf: "center",
      paddingHorizontal: theme.spacing[2],
    },
    markdownHeading: {
      ...shape,
      width: "44%",
      height: 20,
      marginBottom: theme.spacing[4],
    },
    markdownSubheading: {
      ...shape,
      width: "30%",
      height: 16,
      marginTop: theme.spacing[6],
      marginBottom: theme.spacing[3],
    },
    markdownFull: { ...prose, width: "100%" },
    markdownWide: { ...prose, width: "88%" },
    markdownMedium: { ...prose, width: "62%" },
    markdownShort: { ...prose, width: "40%" },
  };
});
