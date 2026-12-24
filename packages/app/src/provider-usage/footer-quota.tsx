import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useWindowDimensions, type PressableStateCallbackType } from "react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StyleSheet } from "react-native-unistyles";
import { hoverStyle } from "@/styles/hover";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { useIsStrataTheme } from "@/styles/use-is-strata-theme";
import {
  SidebarPopoverRoot,
  SidebarPopoverSurface,
  useSidebarPopoverAnchor,
} from "@/components/sidebar/sidebar-popover";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useAppSettings } from "@/hooks/use-settings";
import { useUsageHostId } from "@/usage/hosts";
import { useUsageSetting } from "@/usage/setting";
import { quotaAccounts, type QuotaAccount } from "./global-quota";
import { QuotaAccountList } from "./quota-account-list";
import { QuotaFooter } from "./quota-footer";
import { quotaCellLayout, quotaCellSeries } from "./quota-timeline";
import { QuotaCells, quotaCellsLabel } from "./quota-timelines";
import type { ProviderUsageView } from "./types";
import { useProviderUsage } from "./use-provider-usage";
import { resetAccountIds, useExpiringResets } from "./use-reset-expiry";

/**
 * Each account's week as a small chart, one per account however many there are: on the right of
 * the sidebar's identity row while they fit there, otherwise on rows of their own beneath it,
 * which the list above makes room for. Pressing it opens the quotas, with each account's
 * windows, balances and actions.
 */
export function SidebarFooterQuota({
  rowWidth,
  identityWidth,
  controlHeight,
}: {
  rowWidth: number;
  identityWidth: number;
  controlHeight: number;
}) {
  const serverId = useUsageHostId();
  // "Check usage" off means no usage anywhere for that host: the Usage screen says it is off, so
  // the meter hides and stops polling too. Hosts without the setting report it as on.
  const usageSetting = useUsageSetting(serverId);
  // Poll for display only while the meter is on screen: its sidebar open and the app visible.
  // The daemon logs usage history on its own schedule either way.
  const panelActive = useRetainedPanelActive();
  const appVisible = useAppVisible();
  const shown = usageSetting.enabled && panelActive && appVisible;
  const { view } = useProviderUsage(serverId, { enabled: shown, pollUsage: shown });
  // Readings refresh every minute, so minute-precision countdowns only need the render time.
  const now = useMemo(() => (view.kind === "ready" ? Date.now() : 0), [view]);
  const accounts = useMemo(() => quotaAccounts(view, now), [view, now]);
  const { providerMark } = useAppSettings().settings;
  const series = useMemo(
    () => quotaCellSeries(accounts, now, providerMark),
    [accounts, now, providerMark],
  );
  // One measurement drives everything: the row's width and the name block's steady width. Two
  // live measurements would update on different frames while the sidebar is dragged and make the
  // chart jump between sizes.
  const besideRoom = rowWidth - identityWidth - MIN_OPEN_SPACE - TRIGGER_PADDING * 2;
  const belowRoom = rowWidth - TRIGGER_PADDING * 2;
  const layout = useMemo(
    () => quotaCellLayout(series, rowWidth, besideRoom, belowRoom),
    [series, rowWidth, besideRoom, belowRoom],
  );
  const below = layout.placement === "below";
  const resetIds = useMemo(() => resetAccountIds(accounts), [accounts]);
  const expiring = useExpiringResets(serverId, resetIds, now, shown);
  const [open, setOpen] = useState(false);
  if (!usageSetting.enabled || accounts.length === 0) return null;
  return (
    <SidebarPopoverRoot open={open} onOpenChange={setOpen}>
      <FooterQuotaTrigger
        label={quotaCellsLabel(series, expiring, now) || `${accounts.length} accounts`}
        popoverOpen={open}
        below={below}
        controlHeight={controlHeight}
        onOpen={setOpen}
      >
        <QuotaCells
          cells={layout.cells}
          cellWidth={layout.cellWidth}
          wrapWidth={below ? layout.width : undefined}
          expiring={expiring}
        />
      </FooterQuotaTrigger>
      <FooterQuotaPopover accounts={accounts} serverId={serverId} view={view} now={now} />
    </SidebarPopoverRoot>
  );
}

function FooterQuotaTrigger({
  label,
  popoverOpen,
  below,
  controlHeight,
  onOpen,
  children,
}: {
  label: string;
  /** Keep the hover label out of the way while the accounts popover is open. */
  popoverOpen: boolean;
  /** The charts have rows of their own under the installation name. */
  below: boolean;
  controlHeight: number;
  onOpen: (open: boolean) => void;
  children: ReactNode;
}) {
  const { anchorTo } = useSidebarPopoverAnchor("SidebarFooterQuota");
  const press = useCallback(() => onOpen(true), [onOpen]);
  const heightStyle = useMemo(
    () => inlineUnistylesStyle({ minHeight: controlHeight }),
    [controlHeight],
  );
  // Hover is browser-owned CSS so it clears when the sidebar reflows under a resting cursor.
  const triggerStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.trigger,
      below && styles.triggerBelow,
      heightStyle,
      styles.triggerHoverable,
      pressed && styles.triggerHovered,
    ],
    [heightStyle, below],
  );
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <PressHighlight
          ref={anchorTo}
          accessibilityRole="button"
          accessibilityLabel={`Quotas. ${label}`}
          onPress={press}
          style={triggerStyle}
          testID="sidebar-footer-quota"
        >
          {children}
        </PressHighlight>
      </TooltipTrigger>
      {!popoverOpen ? (
        <TooltipContent side="top" align="end" testID="sidebar-footer-quota-tooltip">
          <TooltipText label="Connected accounts" />
        </TooltipContent>
      ) : null}
    </Tooltip>
  );
}

function FooterQuotaPopover({
  accounts,
  serverId,
  view,
  now,
}: {
  accounts: readonly QuotaAccount[];
  serverId: string | null;
  view: ProviderUsageView;
  now: number;
}) {
  const { width: windowWidth } = useWindowDimensions();
  const strata = useIsStrataTheme();
  // One fixed width, so the lanes do not change with the text around them, but never wider than
  // the window: the rows give the room back from the lane first.
  const size = useMemo(() => {
    const preferred = strata ? POPOVER_WIDTH_STRATA : POPOVER_WIDTH;
    const width = Math.max(
      POPOVER_MIN_WIDTH,
      Math.min(preferred, windowWidth - POPOVER_WINDOW_MARGIN * 2),
    );
    return { minWidth: width, maxWidth: width, maxHeight: POPOVER_MAX_HEIGHT };
  }, [strata, windowWidth]);
  return (
    <SidebarPopoverSurface
      section="footer"
      title={accounts.length === 1 ? "Quota" : "Quotas"}
      testID="sidebar-footer-quota-popover"
      size={size}
    >
      <QuotaAccountList accounts={accounts} serverId={serverId} view={view} now={now} />
      <QuotaFooter view={view} />
    </SidebarPopoverSurface>
  );
}

/**
 * Each account is a full runway row, so the quotas need more room than a plugin popover's
 * default: tall enough to show most accounts without scrolling, and wide enough that a lane is
 * about 290px beside the row's arrow, name and two-line trailing text: 41px a day, or 48px an
 * hour in the Hour view. The Strata themes' whole-name rows keep what comes next beside the
 * reading and take more of the row, so their panel is wider. The width is fixed per theme and
 * capped to the window.
 */
const POPOVER_WIDTH = 600;
const POPOVER_WIDTH_STRATA = 840;
/** Below this the rows drop to their narrow columns; a window narrower still is a sheet. */
const POPOVER_MIN_WIDTH = 320;
/** Room kept between the popover and the window's edges. */
const POPOVER_WINDOW_MARGIN = 16;
const POPOVER_MAX_HEIGHT = 760;

/** Inner room between the highlight's edge and the cells, as on the identity button. */
const TRIGGER_PADDING = 12;
/** The least open space kept between the installation name and the chart. */
const MIN_OPEN_SPACE = 12;

const styles = StyleSheet.create((theme) => ({
  // The toolbar buttons' radius, so the highlight nests inside the card's corner.
  trigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: theme.shape.controlRadius,
    paddingHorizontal: TRIGGER_PADDING,
    paddingVertical: 2,
  },
  // A full row under the name, its charts starting at the name's own inset.
  triggerBelow: { flexBasis: "100%", justifyContent: "flex-start", paddingVertical: 6 },
  triggerHovered: { backgroundColor: theme.colors.surfaceSidebarHover },
  triggerHoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
}));
