import { useCallback, useContext, useMemo, useState } from "react";
import { MarkHint } from "@/components/ui/mark-hint";
import { CHECK_FOR_UPDATES_EXPLANATION } from "@/components/sidebar/explanations";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Text, View, type LayoutChangeEvent, type PressableStateCallbackType } from "react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import { router } from "expo-router";
import { StyleSheet } from "react-native-unistyles";
import { hoverStyle } from "@/styles/hover";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { useFooterLeadingRule } from "@/components/sidebar/footer-rules";
import { SidebarInsetContext, SidebarSectionRule } from "@/components/sidebar/sidebar-separator";
import { useInstallationName } from "@/execution-installation/installation-name";
import { resolveAppVersion } from "@/utils/app-version";
import { describeBuild, formatBuildVersion } from "@/utils/build-version";
import { resolveInterfaceBuild } from "@/utils/live-revision";
import { useQueryClient } from "@tanstack/react-query";
import { buildSettingsSectionRoute } from "@/utils/host-routes";
import { triggerVortonUpdateCheck } from "@/vorton-updates/use-update";
import { useThemeDimension } from "@/appearance/shape";
import { SidebarFooterQuota } from "@/provider-usage/footer-quota";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useVortonTouch } from "@/vorton-touch";
import { VorteoLogo } from "@/components/icons/paseo-logo";

/**
 * On a phone the sidebar fills the screen, so this last row sits in the display's rounded bottom
 * corners, which safe-area insets do not describe. Inset both ends by roughly the corner's reach.
 */
const SCREEN_CORNER_ALLOWANCE = 20;

/**
 * The same compact row closes the main and settings sidebars. On the left, one block names the
 * installation over its version, behind the product logo at the height of those two lines, and
 * opens Maintenance, where update status lives. On the right, the quota timelines open every
 * account's quotas, or wrap beneath when the block leaves them no room.
 */
export function SidebarIdentityFooter({
  onOpenUpdates,
  versionTestID = "sidebar-version",
}: {
  /** Settings selects its own section; elsewhere the footer navigates there. */
  onOpenUpdates?: () => void;
  versionTestID?: string;
}) {
  const name = useInstallationName();
  const insets = useSafeAreaInsets();
  const compact = useIsCompactFormFactor();
  const touch = useVortonTouch();
  const cornerInset = compact && touch;
  // The card's padding already holds the highlights off its bottom and side edges by the sidebar
  // inset. Adding the same inset above and trimming both buttons by it keeps the row the same
  // total height while giving the hover pills symmetric top, bottom and side margins.
  const sidebarInset = useContext(SidebarInsetContext);
  const sidebarControlHeight = useThemeDimension("sidebarControlHeight");
  const controlMinHeight = sidebarControlHeight - sidebarInset;
  // A margin rather than padding, so the measured row width (and the quota chart) shrinks too.
  const footerStyle = useMemo(
    () => [
      styles.footer,
      inlineUnistylesStyle({ paddingTop: sidebarInset }),
      cornerInset && {
        marginLeft: insets.left + SCREEN_CORNER_ALLOWANCE,
        marginRight: insets.right + SCREEN_CORNER_ALLOWANCE,
      },
    ],
    [cornerInset, insets.left, insets.right, sidebarInset],
  );
  const identityHeightStyle = useMemo(
    () => inlineUnistylesStyle({ minHeight: controlMinHeight }),
    [controlMinHeight],
  );
  const identityStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.identity,
      identityHeightStyle,
      styles.identityHoverable,
      pressed && styles.identityHovered,
    ],
    [identityHeightStyle],
  );
  const rule = useFooterLeadingRule("identity");
  const queryClient = useQueryClient();
  // Committed work since the running version's release shows as `+N`, in Live dev and in a
  // published build alike; a build that could not be counted shows its commit.
  const build = resolveInterfaceBuild(resolveAppVersion());
  const versionText = formatBuildVersion(build);
  const buildText = describeBuild(build);
  const updatesHint = useMemo(
    () => ({
      label: CHECK_FOR_UPDATES_EXPLANATION.label,
      description: `Interface ${buildText} ${CHECK_FOR_UPDATES_EXPLANATION.description}`,
    }),
    [buildText],
  );
  const [rowWidth, setRowWidth] = useState(0);
  const [identityWidth, setIdentityWidth] = useState(0);
  const measureRow = useCallback((event: LayoutChangeEvent) => {
    setRowWidth(Math.floor(event.nativeEvent.layout.width));
  }, []);
  // The block never shrinks, so its width only changes with its text, not while dragging.
  const measureIdentity = useCallback((event: LayoutChangeEvent) => {
    setIdentityWidth(Math.ceil(event.nativeEvent.layout.width));
  }, []);
  // The logo stands as tall as the name and version together, whatever the text size setting.
  const [textHeight, setTextHeight] = useState(0);
  const measureText = useCallback((event: LayoutChangeEvent) => {
    setTextHeight(Math.round(event.nativeEvent.layout.height));
  }, []);
  const openUpdates = useCallback(() => {
    if (onOpenUpdates) {
      onOpenUpdates();
      return;
    }
    triggerVortonUpdateCheck(queryClient);
    router.push(buildSettingsSectionRoute("maintenance"));
  }, [onOpenUpdates, queryClient]);
  return (
    <>
      {rule ? <SidebarSectionRule /> : null}
      <View style={footerStyle} onLayout={measureRow} testID="sidebar-identity-footer">
        <MarkHint {...updatesHint}>
          <PressHighlight
            onPress={openUpdates}
            accessibilityRole="button"
            accessibilityLabel={`${name}, ${versionText}. Check for updates`}
            style={identityStyle}
            onLayout={measureIdentity}
            testID={versionTestID}
          >
            {textHeight > 0 ? (
              <View
                accessibilityElementsHidden
                importantForAccessibility="no"
                testID="sidebar-installation-logo"
              >
                <VorteoLogo size={textHeight} />
              </View>
            ) : null}
            <View style={styles.identityText} onLayout={measureText}>
              <Text style={styles.name} numberOfLines={1} testID="sidebar-installation-name">
                {name}
              </Text>
              <Text style={styles.version} numberOfLines={1}>
                {versionText}
              </Text>
            </View>
          </PressHighlight>
        </MarkHint>
        <SidebarFooterQuota
          rowWidth={rowWidth}
          identityWidth={identityWidth}
          controlHeight={controlMinHeight}
        />
      </View>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    flexDirection: "row",
    // The account charts take a row of their own when they do not fit beside the name.
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[1],
    // Like the toolbar above, the buttons reach the card's inner edge so their highlights nest
    // just inside its border; the text keeps its distance through the buttons' own padding.
    // The top padding is the sidebar inset, set inline.
    paddingHorizontal: 0,
    paddingBottom: 0,
  },
  // Ghost-button chrome around a two-line block, with the toolbar buttons' radius.
  identity: {
    flexShrink: 0,
    // Never cut short to make room: the account charts wrap beneath instead.
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    borderRadius: theme.shape.controlRadius,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: 2,
  },
  identityText: { flexShrink: 1, minWidth: 0, justifyContent: "center" },
  identityHovered: { backgroundColor: theme.colors.surfaceSidebarHover },
  identityHoverable: hoverStyle({
    backgroundColor: theme.colors.surfaceSidebarHover,
  }),
  name: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
  version: {
    fontSize: theme.fontSize.sm - 1,
    color: theme.colors.foregroundExtraMuted,
  },
}));
