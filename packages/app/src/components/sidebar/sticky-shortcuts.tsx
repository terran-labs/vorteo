import { router, usePathname } from "expo-router";
import {
  CalendarClock,
  Globe,
  History,
  LayoutDashboard,
  MessageCircleQuestion,
  Pin,
  type LucideIcon,
} from "lucide-react-native";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { buildSchedulesRoute, buildSessionsRoute } from "@/utils/host-routes";
import { useVortonTouch } from "@/vorton-touch";
import { sidebarContainerRowStyles } from "./container-row";
import {
  GLOBAL_CARD_KINDS,
  expandGlobalCard,
  useGlobalCardsPresence,
  type GlobalCardKind,
} from "./global-card-shell";
import { useSidebarScrollTop } from "./list-reach";
import { useSidebarPageRows, type SidebarPageId } from "./sidebar-nav-rows";

/** The glyph each row leads with in its own heading, at that heading's size. */
const ICON_SIZE = 14;
const PAGE_ICONS: Record<SidebarPageId, LucideIcon> = {
  dashboard: LayoutDashboard,
  history: History,
  schedules: CalendarClock,
};
const SECTION_ICONS: Partial<Record<GlobalCardKind, LucideIcon>> = {
  globalPinned: Pin,
  globalPreviews: Globe,
  globalQuestions: MessageCircleQuestion,
};
const THEMED_ICONS = new Map(
  [...Object.values(PAGE_ICONS), ...Object.values(SECTION_ICONS)].map(
    (icon) => [icon, withUnistyles(icon)] as const,
  ),
);
const SELECTED = { selected: true } as const;
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const selectedColor = (theme: Theme) => ({ color: theme.colors.foreground });

function ShortcutButton({
  icon,
  label,
  selected = false,
  onPress,
  testID,
}: {
  icon: LucideIcon;
  label: string;
  selected?: boolean;
  onPress: () => void;
  testID: string;
}) {
  const touch = useVortonTouch();
  const buttonStyle = useMemo(
    () => [
      styles.button,
      touch && styles.buttonTouch,
      selected ? styles.buttonSelected : styles.buttonIdle,
    ],
    [selected, touch],
  );
  // On web the glyph strokes with the button's CSS color, which brightens on hover.
  const Icon = icon;
  const Themed = THEMED_ICONS.get(icon);
  const glyph =
    isWeb || !Themed ? (
      <Icon size={ICON_SIZE} color="currentColor" />
    ) : (
      <Themed size={ICON_SIZE} uniProps={selected ? selectedColor : mutedColor} />
    );
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <PressHighlight
          accessible
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={selected ? SELECTED : undefined}
          onPress={onPress}
          style={buttonStyle}
          highlightStyle={sidebarContainerRowStyles.rowPressed}
          testID={testID}
        >
          {glyph}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8}>
        <Text style={styles.tooltipText}>{label}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function PageShortcut({ page, toTop }: { page: SidebarPageId; toTop: () => void }) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const open = useCallback(() => {
    toTop();
    if (page === "dashboard") router.navigate("/dashboard");
    else if (page === "history") router.push(buildSessionsRoute());
    else router.push(buildSchedulesRoute());
  }, [page, toTop]);
  let label = "Dashboard";
  let selected = pathname === "/dashboard";
  if (page === "history") {
    label = t(builtinSidebarNavLabelKey("history"));
    selected = pathname.includes("/sessions");
  } else if (page === "schedules") {
    label = t(builtinSidebarNavLabelKey("schedules"));
    selected = pathname.includes("/schedules");
  }
  return (
    <ShortcutButton
      icon={PAGE_ICONS[page]}
      label={label}
      selected={selected}
      onPress={open}
      testID={`sidebar-shortcut-${page}`}
    />
  );
}

function SectionShortcut({
  kind,
  icon,
  toTop,
}: {
  kind: GlobalCardKind;
  icon: LucideIcon;
  toTop: () => void;
}) {
  const { t } = useTranslation();
  const open = useCallback(() => {
    toTop();
    expandGlobalCard(kind, useGlobalCardsPresence.getState().exclusive);
  }, [kind, toTop]);
  let label = t("sidebar.pinned.title");
  if (kind === "globalPreviews") label = "Live previews";
  else if (kind === "globalQuestions") label = "Questions";
  return (
    <ShortcutButton icon={icon} label={label} onPress={open} testID={`sidebar-shortcut-${kind}`} />
  );
}

/** The page rows and global sections the pinned icon row stands in for; null when there are none. */
function useStickyShortcutItems() {
  const pages = useSidebarPageRows();
  const shown = useGlobalCardsPresence((state) => state.shown);
  return useMemo(() => {
    const sections = GLOBAL_CARD_KINDS.filter((kind) => shown.has(kind) && SECTION_ICONS[kind]);
    return pages.length + sections.length > 0 ? { pages, sections } : null;
  }, [pages, shown]);
}

/** Whether a scrolled floating sidebar shows the pinned icon row, which leads back to its top. */
export function useHasStickyShortcuts(): boolean {
  return useStickyShortcutItems() !== null;
}

/**
 * A fixed row of icons for the page rows and global sections that scroll with the sidebar list.
 * It overlays the top of the list once the last of them has scrolled out of view, so nothing
 * shifts when it appears. Each icon returns the list to its top, then opens its page or section.
 */
export function SidebarStickyShortcuts() {
  const pastTopBlock = useSidebarScrollTop((state) => state.pastTopBlock);
  const scrollToTop = useSidebarScrollTop((state) => state.scrollToTop);
  const items = useStickyShortcutItems();
  const toTop = useCallback(() => scrollToTop?.(), [scrollToTop]);
  if (!pastTopBlock || !items) return null;
  return (
    <View style={styles.row} testID="sidebar-sticky-shortcuts">
      {items.pages.map((page) => (
        <PageShortcut key={page} page={page} toTop={toTop} />
      ))}
      {items.sections.map((kind) => (
        <SectionShortcut key={kind} kind={kind} icon={SECTION_ICONS[kind] ?? Pin} toTop={toTop} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    zIndex: 2,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingBottom: theme.spacing[1],
    backgroundColor: theme.colors.surfaceSidebar,
  },
  button: {
    width: 28,
    height: 28,
    borderRadius: theme.shape.controlRadius,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonTouch: { width: 44, height: 44 },
  buttonIdle: hoverStyle(
    { backgroundColor: theme.colors.surfaceSidebarHover, color: theme.colors.foreground },
    { color: theme.colors.foregroundMuted },
  ),
  buttonSelected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    _web: { color: theme.colors.foreground },
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
