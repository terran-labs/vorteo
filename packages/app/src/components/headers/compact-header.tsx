import { useCallback, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { router } from "expo-router";
import { ArrowLeft } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsFloatingHeader } from "@/components/floating-header";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { SidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { MaintenancePhoneBar } from "@/execution-installation/maintenance-status";
import { SidebarSyncNoticeButton, useOfflineIndicator } from "@/sidebar-state/status";
import { useIsSidebarSurfaceVisible } from "@/sidebar-state/sidebar-surface-visibility";
import {
  IconButtonChromeProvider,
  compactHeaderChromeScope,
  iconButtonChromeGlyphSize,
  mutedIconColorMapping,
} from "@/components/ui/icon-button-chrome";
import { HEADER_INNER_HEIGHT_MOBILE, HEADER_TOP_PADDING_MOBILE } from "@/constants/layout";
import { useIsDockedChrome } from "@/appearance/shape";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { TitlebarDragRegion } from "@/components/desktop/titlebar-drag-region";
import { useWindowChromeSource, WindowChromeSafeArea } from "@/utils/desktop-window";

const ThemedArrowLeft = withUnistyles(ArrowLeft);

const NO_SHORTCUT: ShortcutKey[] = [];

interface CompactHeaderProps {
  /** The leading island: the sidebar menu, or a back button. */
  navigation: "menu" | "back";
  /** Back button action. Defaults to navigating back. */
  onBack?: () => void;
  title?: string;
  titleContent?: ReactNode;
  titleTestID?: string;
  /** Drawn instead of the title's text, with the line under it kept. */
  titleLine?: ReactNode;
  /** A line under the title. */
  subtitle?: ReactNode;
  /** Show a placeholder instead of the title while it loads. */
  loading?: boolean;
  /** Icon actions inherit the island chrome through the shared button primitives. */
  actions?: ReactNode;
}

/**
 * The phone header: the navigation button and the screen's actions sit in islands, with the title
 * left-aligned between them. In flow it paints the toolbar surface and divider the open sidebar's
 * toolbar uses, from the screen's top edge with the safe area included; the shell gives the status
 * bar region the same surface. Floating over content
 * it draws no background; `FloatingHeaderLayout`'s fade in the same surface gives the icons
 * contrast. Its height matches the old flat header, so anything offset by the header height
 * still lines up.
 */
export function CompactHeader({
  navigation,
  onBack,
  title,
  titleContent,
  titleTestID,
  titleLine,
  subtitle,
  loading = false,
  actions,
}: CompactHeaderProps) {
  const insets = useSafeAreaInsets();
  const floating = useIsFloatingHeader();
  const chrome = compactHeaderChromeScope(useIsDockedChrome());
  const rootStyle = useMemo(
    () => [
      styles.root,
      !floating && styles.surface,
      {
        paddingTop: insets.top + HEADER_TOP_PADDING_MOBILE,
        marginLeft: insets.left,
        marginRight: insets.right,
      },
    ],
    [floating, insets.top, insets.left, insets.right],
  );
  const twoLineTitle = !titleContent && !loading && Boolean(title) && Boolean(subtitle);
  const titleGroupStyle = useMemo(
    () => [styles.titleGroup, twoLineTitle && styles.twoLineTitleGroup],
    [twoLineTitle],
  );

  return (
    <IconButtonChromeProvider value={chrome}>
      <View>
        <View style={rootStyle}>
          <CompactHeaderRow>
            <View style={styles.island}>
              {navigation === "menu" ? <SidebarMenuToggle /> : <BackButton onBack={onBack} />}
            </View>
            <View style={titleGroupStyle}>
              {titleContent ?? (
                <CompactHeaderTitle
                  loading={loading}
                  title={title}
                  titleTestID={titleTestID}
                  titleLine={titleLine}
                  subtitle={subtitle}
                />
              )}
            </View>
            <CompactHeaderTrailingIsland actions={actions} />
          </CompactHeaderRow>
        </View>
        <MaintenancePhoneBar />
      </View>
    </IconButtonChromeProvider>
  );
}

function CompactHeaderTrailingIsland({ actions }: { actions?: ReactNode }) {
  const sidebarVisible = useIsSidebarSurfaceVisible();
  const offlineIndicator = useOfflineIndicator();
  const showOffline = !sidebarVisible && offlineIndicator !== null;
  if (!actions && !showOffline) return null;
  return (
    <View style={styles.island}>
      {showOffline && offlineIndicator ? (
        <SidebarSyncNoticeButton
          indicator={offlineIndicator}
          variant="header"
          tooltipSide="bottom"
          tooltipAlign="end"
        />
      ) : null}
      {actions}
    </View>
  );
}

/**
 * In a browser app window with its title bar hidden, the row keeps clear of the window's buttons
 * and its empty part moves the window. Phones and the desktop app keep the plain row.
 */
function CompactHeaderRow({ children }: { children: ReactNode }) {
  const besideWindowButtons = useWindowChromeSource() === "browser";
  if (!besideWindowButtons) return <View style={styles.row}>{children}</View>;
  return (
    <WindowChromeSafeArea placement="inline" style={styles.row}>
      <TitlebarDragRegion />
      {children}
    </WindowChromeSafeArea>
  );
}

function CompactHeaderTitle({
  loading,
  title,
  titleTestID,
  titleLine,
  subtitle,
}: Pick<CompactHeaderProps, "title" | "titleTestID" | "titleLine" | "subtitle"> & {
  loading: boolean;
}) {
  if (loading) {
    return <View style={styles.titleSkeleton} />;
  }
  if (titleLine) {
    return (
      <>
        {titleLine}
        {subtitle}
      </>
    );
  }
  return (
    <>
      {title ? (
        <Text
          style={subtitle ? styles.title : styles.singleLineTitle}
          numberOfLines={1}
          testID={titleTestID}
        >
          {title}
        </Text>
      ) : null}
      {subtitle}
    </>
  );
}

function BackButton({ onBack }: { onBack?: () => void }) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => {
    if (onBack) {
      onBack();
      return;
    }
    router.back();
  }, [onBack]);
  return (
    <HeaderToggleButton
      onPress={handlePress}
      tooltipLabel={t("common.actions.back")}
      tooltipKeys={NO_SHORTCUT}
      tooltipSide="right"
      testID="header-back-button"
      accessibilityRole="button"
      accessibilityLabel={t("common.actions.back")}
    >
      <ThemedArrowLeft
        size={iconButtonChromeGlyphSize("large")}
        strokeWidth={1.5}
        uniProps={mutedIconColorMapping}
      />
    </HeaderToggleButton>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Standard themes keep tight horizontal margins matching the 3px top/bottom inset so the
  // Vorteo logo and ⋮ sit close to the edges; Strata keeps its wider inset.
  root: {
    paddingHorizontal: theme.docked ? theme.spacing[3] : theme.spacing[1],
  },
  // The same surface and divider as the open sidebar's toolbar.
  surface: {
    backgroundColor: theme.colors.surfaceWorkspace,
    borderBottomWidth: theme.docked ? 1 : 0,
    borderBottomColor: theme.colors.divider,
  },
  row: {
    height: HEADER_INNER_HEIGHT_MOBILE,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.docked ? theme.spacing[2] : theme.spacing[1],
  },
  titleGroup: {
    flex: 1,
    minWidth: 0,
    // Both title lines receive the remaining width; text alignment does not size the slot.
    alignItems: "stretch",
  },
  // Two text lines put their glyphs low in their line boxes: measured on an iPhone, the block's
  // optical center sat about 2pt under the icon buttons' center. The extra bottom padding lifts
  // the centered block by half its height, 1.5px.
  twoLineTitleGroup: {
    paddingBottom: 3,
  },
  island: {
    flexDirection: "row",
    alignItems: "center",
  },
  title: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
    textAlign: "left",
  },
  // A title without a subtitle has the header to itself, so it reads one step larger.
  singleLineTitle: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
    textAlign: "left",
  },
  titleSkeleton: {
    width: 140,
    maxWidth: "100%",
    height: 22,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    opacity: 0.25,
  },
}));
