import { memo, useCallback, useMemo } from "react";
import {
  Pressable,
  Text,
  View,
  type NativeSyntheticEvent,
  type NativeScrollEvent,
  type PressableStateCallbackType,
} from "react-native";
import { ExternalLink, Gift } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";

import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { VisuallyHiddenText } from "@/components/ui/visually-hidden";
import {
  iconButtonChromeGlyphSize,
  iconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { StatusBadge } from "@/components/ui/status-badge";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { resolveAppVersion } from "@/utils/app-version";
import { openExternalUrl } from "@/utils/open-external-url";
import { useBundledNotes } from "./bundled-notes";
import { useChangelog, type ChangelogState } from "./changelog-source";
import { useRevealedReleases } from "./use-revealed-releases";
import {
  formatChangelogDate,
  mergeChangelogReleases,
  type ChangelogTimelineRelease,
  type ChangelogSection,
} from "./parse-changelog";

const WEBSITE_CHANGELOG_URL = "https://github.com/terran-labs/vorteo/blob/main/VORTEO_CHANGELOG.md";

const ThemedGift = withUnistyles(Gift);
const ThemedExternalLink = withUnistyles(ExternalLink);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const sheetLeadingIcon = <ThemedGift size={ICON_SIZE.md} uniProps={mutedColorMapping} />;
// The chrome's hover is CSS `:hover`, so only the press state feeds it.
const websiteButtonStyle = ({ pressed }: PressableStateCallbackType) =>
  iconButtonChromeStyle({ size: "large", state: { pressed } });

interface ChangelogSheetProps {
  visible: boolean;
  onClose: () => void;
}

export function ChangelogSheet({ visible, onClose }: ChangelogSheetProps) {
  const { t } = useTranslation();

  const bundled = useBundledNotes({ enabled: visible });
  const { state, reload } = useChangelog(visible);
  const releases = useMemo(() => {
    // Nothing shows until the bundled notes settle, so they never reorder the list under the reader.
    if (bundled.state.status === "loading") return [];
    const custom = bundled.state.status === "ready" ? bundled.state.releases : [];
    const upstream = state.status === "ready" ? state.releases : [];
    return mergeChangelogReleases(custom, upstream);
  }, [bundled.state, state]);
  const status = bundled.state.status === "ready" ? state : bundled.state;
  const reloadBundled = bundled.reload;
  const retry = useCallback(() => {
    reloadBundled();
    reload();
  }, [reloadBundled, reload]);
  const hasReleases = visible && releases.length > 0;
  const { count, showMore } = useRevealedReleases(hasReleases);

  const loadOnScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      if (
        count < releases.length &&
        contentOffset.y + layoutMeasurement.height >= contentSize.height - 300
      )
        showMore();
    },
    [count, releases.length, showMore],
  );

  const handleOpenWebsite = useCallback(() => {
    void openExternalUrl(WEBSITE_CHANGELOG_URL);
  }, []);

  const header: SheetHeader = useMemo(
    () => ({
      title: t("changelog.title"),
      leading: sheetLeadingIcon,
      actions: (
        <Pressable
          onPress={handleOpenWebsite}
          hitSlop={8}
          style={websiteButtonStyle}
          accessibilityRole="button"
          accessibilityLabel={t("changelog.openWebsite")}
          testID="changelog-open-website"
        >
          <ThemedExternalLink
            size={iconButtonChromeGlyphSize("large")}
            uniProps={mutedColorMapping}
          />
        </Pressable>
      ),
    }),
    [handleOpenWebsite, t],
  );

  return (
    <AdaptiveModalSheet
      compactFullScreen
      header={header}
      visible={visible}
      onClose={onClose}
      snapPoints={SNAP_POINTS}
      desktopMaxWidth={620}
      desktopHeight="85%"
      testID="changelog-sheet"
      onScroll={loadOnScroll}
    >
      <View style={styles.releaseList}>
        <ChangelogBody releases={releases} shownReleases={count} />
        <ChangelogStatus state={status} onRetry={retry} />
      </View>
    </AdaptiveModalSheet>
  );
}

const SNAP_POINTS = ["85%", "95%"];

const SKELETON_RELEASES = ["first", "second"] as const;
const SKELETON_LINES = ["skeletonLineLong", "skeletonLineFull", "skeletonLineMedium"] as const;

/** Two releases in the loaded layout: a ruled heading, a section title and its entries. */
function ChangelogSkeleton() {
  const pulse = useSkeletonPulse();
  return SKELETON_RELEASES.map((release) => (
    <View key={release} style={styles.release}>
      <View style={styles.releaseHeading}>
        <View style={styles.skeletonVersionLine}>
          <SkeletonPulse pulse={pulse} style={styles.skeletonVersion} />
        </View>
        <View style={styles.headingSpacer} />
        <SkeletonPulse pulse={pulse} style={styles.skeletonDate} />
      </View>
      <View style={styles.section}>
        <SkeletonPulse pulse={pulse} style={styles.skeletonSectionTitle} />
        {SKELETON_LINES.map((line) => (
          <View key={line} style={styles.skeletonLine}>
            <SkeletonPulse pulse={pulse} style={styles[line]} />
          </View>
        ))}
      </View>
    </View>
  ));
}

interface ChangelogStatusProps {
  state: ChangelogState;
  onRetry: () => void;
}

function ChangelogStatus({ state, onRetry }: ChangelogStatusProps) {
  const { t } = useTranslation();

  if (state.status === "loading") {
    return (
      <View style={styles.releaseList} aria-busy testID="changelog-loading">
        <VisuallyHiddenText live>{t("changelog.title")}</VisuallyHiddenText>
        <ChangelogSkeleton />
      </View>
    );
  }

  if (state.status === "error") {
    return (
      <View style={styles.centered}>
        <Alert
          size="md"
          variant="error"
          title={t("changelog.error.title")}
          description={t("changelog.error.description")}
          testID="changelog-error"
        >
          <Button variant="outline" onPress={onRetry} testID="changelog-retry">
            {t("common.actions.retry")}
          </Button>
        </Alert>
      </View>
    );
  }

  return null;
}

interface ChangelogBodyProps {
  releases: ChangelogTimelineRelease[];
  shownReleases: number;
}

function ChangelogBody({ releases, shownReleases }: ChangelogBodyProps) {
  const appVersion = useMemo(() => resolveAppVersion()?.replace(/^v/i, "") ?? null, []);
  const visibleReleases = useMemo(() => {
    // Parallel branches can publish the same version on the same date; number the repeats.
    const seen = new Map<string, number>();
    return releases.slice(0, shownReleases).map((release) => {
      const base = `${release.source}:${release.version}:${release.date}`;
      const occurrence = seen.get(base) ?? 0;
      seen.set(base, occurrence + 1);
      return { release, key: occurrence === 0 ? base : `${base}:${occurrence}` };
    });
  }, [releases, shownReleases]);

  return (
    <View style={styles.releaseList}>
      {visibleReleases.map(({ release, key }) => (
        <ReleaseView key={key} release={release} isCurrent={release.version === appVersion} />
      ))}
    </View>
  );
}

interface ReleaseViewProps {
  release: ChangelogTimelineRelease;
  isCurrent: boolean;
}

const ReleaseView = memo(function ReleaseView({ release, isCurrent }: ReleaseViewProps) {
  const { t } = useTranslation();
  const date = formatChangelogDate(release.date);

  return (
    <View style={styles.release} testID={`changelog-release-${release.version}`}>
      <Text style={styles.sourceTitle}>{release.source}</Text>
      <View style={styles.releaseHeading}>
        <Text style={styles.version}>{release.version}</Text>
        {isCurrent ? <StatusBadge label={t("changelog.installed")} /> : null}
        <View style={styles.headingSpacer} />
        {date ? <Text style={styles.date}>{date}</Text> : null}
      </View>
      {keyChangelogSections(release.sections).map(({ key, section }) => (
        <View key={key} style={styles.section}>
          {section.title ? <Text style={styles.sectionTitle}>{section.title}</Text> : null}
          {section.body ? <MarkdownRenderer text={section.body} compact /> : null}
        </View>
      ))}
    </View>
  );
});

/** A release can repeat a section title; the occurrence keeps the key stable. */
function keyChangelogSections(
  sections: readonly ChangelogSection[],
): { key: string; section: ChangelogSection }[] {
  const seen = new Map<string, number>();
  return sections.map((section) => {
    const title = section.title ?? "";
    const occurrence = seen.get(title) ?? 0;
    seen.set(title, occurrence + 1);
    return { key: `${title}:${occurrence}`, section };
  });
}

const styles = StyleSheet.create((theme) => ({
  sourceTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  centered: {
    flex: 1,
    minHeight: 160,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
  },
  releaseList: {
    gap: theme.spacing[8],
    paddingBottom: theme.spacing[4],
  },
  release: {
    gap: theme.spacing[4],
  },
  releaseHeading: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingBottom: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  headingSpacer: {
    flex: 1,
  },
  version: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  date: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  section: {
    gap: theme.spacing[2],
  },
  // Line boxes for the heading and entry text, so the bars keep the loaded rows' heights.
  skeletonVersionLine: {
    height: Math.round(theme.fontSize.lg * 1.2),
    justifyContent: "center",
  },
  skeletonVersion: {
    width: 96,
    height: 14,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  skeletonDate: {
    width: 72,
    height: 10,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  skeletonSectionTitle: {
    width: 88,
    height: 10,
    marginVertical: 2,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  skeletonLine: {
    height: 20,
    justifyContent: "center",
  },
  skeletonLineLong: {
    width: "82%",
    height: 12,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  skeletonLineFull: {
    width: "96%",
    height: 12,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  skeletonLineMedium: {
    width: "58%",
    height: 12,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  sectionTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
}));
