import { useOpenVorteoSetupGuide } from "@/onboarding";
import { useLayoutEffect } from "react";
import { useSidebarSpacing } from "@/styles/sidebar-spacing";
import { useAddHost } from "@/hosts/add-host";
import {
  SidebarWidthContext,
  sidebarPresentationWidth,
  SIDEBAR_EXPAND_NEEDS_ROOM,
  SidebarCanExpandContext,
  useSidebarWidth,
} from "./sidebar/sidebar-width";
import {
  SidebarWorkspaceMetricsContext,
  sidebarListWidth,
  sidebarWidthDuringResize,
  useWorkspaceRowMode,
} from "./sidebar/workspace-row-budget";
import { panelHeaderInset, usePanelSpacing } from "@/styles/use-panel-spacing";
import { densityIconSize } from "@/styles/density";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { followRowSurface, hoverStyle, rowSurface } from "@/styles/hover";
import { isWeb } from "@/constants/platform";
import { useResponsiveSidebar } from "@/hooks/use-responsive-sidebar";
import { usePointerResize } from "./use-pointer-resize";
import { useMenuContext } from "@/components/ui/menu/menu-context";
import { SidebarMenuToggle } from "@/components/headers/menu-header";
import { ThemePreviewGrid } from "@/screens/settings/appearance/theme-preview-grid";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useOpenNewWorkspace } from "@/hooks/use-open-new-workspace";
import { useVortonTouch } from "@/vorton-touch";
import {
  SIDEBAR_TOUCH_CONTROL_HEIGHT,
  useIsDockedChrome,
  useIsHairlineAffordance,
} from "@/appearance/shape";

import { router, usePathname } from "expo-router";
import { useVortonCompatibilityCallout } from "./vorton-compatibility-callout";
import {
  Search,
  ChevronsDownUp,
  ChevronsUp,
  ChevronsUpDown,
  FolderPlus,
  Link2,
  Folder,
  Plus,
  History,
  CalendarClock,
  GitBranch,
  Settings,
  MoreVertical,
  MessageCircleCheck,
  PanelLeftOpen,
  LayoutDashboard,
} from "lucide-react-native";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { type LucideIcon } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import {
  cloneElement,
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Animated as RNAnimated,
  Pressable,
  type LayoutChangeEvent,
  StyleSheet as RNStyleSheet,
  Text,
  View,
} from "react-native";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { Gesture } from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import { Button } from "@/components/ui/button";
import { useThreadCapabilitiesReview } from "@/thread-capabilities/review-modal";
import { CompactProjectRail } from "./sidebar/compact-project-rail";
import {
  resolveFloatingScrolledToolbarFit,
  resolveSidebarToolbarBesideWindow,
  SIDEBAR_TOOLBAR_GROUP_GAP,
  SIDEBAR_TOOLBAR_HAIRLINE_GAP,
  SIDEBAR_TOOLBAR_OPTIONAL_BUTTONS,
  sidebarToolbarButtonSize,
  sidebarToolbarFit,
} from "./sidebar/sidebar-toolbar-fit";
import { DOCKED_SIDEBAR_GAP, floatingPanelStyles } from "@/styles/floating-panel";
import { COMPACT_RAIL_MARGIN, SIDEBAR_OUTER_GAP } from "@/stores/panel-store/state";
import { TitlebarDragRegion } from "@/components/desktop/titlebar-drag-region";

import {
  desktopSidebarHasRoomToExpand,
  resolveDesktopSidebarCompact,
  resolveDesktopSidebarPanels,
  resolveDesktopSidebarWidth,
} from "@/components/desktop-sidebar-layout";
import {
  SIDEBAR_RESIZE_ACTIVATION_OFFSET,
  SIDEBAR_RESIZE_FAIL_OFFSET,
} from "@/components/sidebar-resize-handle-layout";

import { useSidebarDisplayPreferenceSection } from "@/components/sidebar/display-preferences/menu";
import { SidebarInsetContext, SidebarSeparator } from "@/components/sidebar/sidebar-separator";
import { DesktopSidebarSections } from "@/components/sidebar/desktop-sidebar-sections";
import { useSidebarListTop, useSidebarPinsPlace } from "@/components/sidebar/list-top";
import { reportSidebarTopBlockEnd, useSidebarScrollTop } from "@/components/sidebar/list-reach";
import { QuestionsBubbleIcon } from "@/components/sidebar/questions-bubble-icon";
import { SidebarRailTopIcons } from "@/components/sidebar/rail-top-icons";
import {
  requestGlobalQuestionsModal,
  useQuestionFocusRequest,
} from "@/open-questions/focus-request";
import { useGlobalQuestionsSummary } from "@/open-questions/global-card";
import type { StatusBadgeVariant } from "@/components/ui/status-badge";
import { SidebarNavRows } from "@/components/sidebar/sidebar-nav-rows";
import { SidebarGlobalCards } from "@/components/sidebar/global-cards";
import {
  StickyThreadSectionHeading,
  ThreadSectionHeading,
  useHasThreadSections,
  useOpenThreadSection,
} from "@/components/sidebar/thread-sections";
import { ThreadSectionsFrame } from "@/components/sidebar/thread-sections-frame";
import {
  resolveHomeBarLayout,
  resolveHomeLinksParts,
  type HomeBarLayout,
  type HomePage,
} from "@/components/sidebar/home-links";
import { VorteoMarkIcon } from "@/components/ui/vorteo-mark-icon";
import { useLayoutSetting } from "@/layout-settings/use-layout-setting";
import { useSidebarNavItems } from "@/sidebar-nav/use-sidebar-nav-items";

import { SidebarResizeHandle } from "@/components/sidebar-resize-handle";

import { Shortcut } from "@/components/ui/shortcut";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { HEADER_INNER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import { useImportSession } from "@/hooks/use-import-session";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import {
  type SidebarProjectEntry,
  type SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";

import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import type { PinnedSidebarGroups } from "@/hooks/use-sidebar-pins";
import { RetainedPanelActivity } from "@/components/retained-panel";
import type { SidebarWorkspaceGroup } from "@/components/sidebar/sidebar-labels";
import type { SidebarProjectIconTarget } from "@/utils/sidebar-project-row-model";
import { type SidebarListMode, useSidebarViewStore } from "@/stores/sidebar-view-store";

import { usePanelStore } from "@/stores/panel-store";
import {
  useOwnedWindowChromeObstruction,
  useOwnsWindowChromeCorner,
  useWindowChromeSource,
  WindowChromeSafeArea,
} from "@/utils/desktop-window";
import { useCloseAgentListGesture } from "@/mobile-panels/gestures";
import { MobilePanelOverlay } from "@/mobile-panels/presentation";
import { buildSchedulesRoute, buildSessionsRoute, buildSettingsRoute } from "@/utils/host-routes";
import { openHostOverview } from "@/navigation/settings-navigation";
import { isDemoSession } from "@/demo/mode";
import { isIsolatedDemoPreview } from "@/demo/preview";
import { SidebarBottomFooter } from "@/components/sidebar/sidebar-bottom-footer";
import {
  SIDEBAR_UNIFIED_BUBBLE_STROKE,
  SIDEBAR_UNIFIED_ICON_STROKE,
} from "@/components/sidebar/icon-metrics";
import { openGlobalCardModal, SidebarHeightContext } from "@/components/sidebar/global-card-shell";
import { SidebarSkeletonReveal } from "@/components/sidebar/sidebar-skeleton-reveal";
import { IconButtonChromeProvider } from "@/components/ui/icon-button-chrome";
import { SidebarAgentListSkeleton } from "./sidebar-agent-list-skeleton";
import { SidebarWorkspaceList } from "./sidebar-workspace-list";
import {
  FolderRailSwitch,
  FolderSidebarHost,
  FolderSidebarSwitch,
  useSidebarNewFolderAction,
} from "@/folders-view/list/folder-sidebar-mount";
import { useFolderCollapseAllState } from "@/folders-view/list/folder-requests";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarThreadFoldStore } from "@/stores/sidebar-thread-fold-store";
import { NEW_FOLDER_LABEL, NEW_LABEL, NEW_THREAD_LABEL } from "@/folders-view/dialogs/words";
import type { SidebarStructure } from "@/folders-view/model/structure";
import { useSidebarStructure } from "@/folders-view/state/use-sidebar-structure";
import { focusSidebarProject } from "@/sidebar-focus/context";

type SidebarTheme = Theme;

function isSidebarSkeletonLoading({
  isInitialLoad,
  hasActiveHostFilter,
  groupMode,
  sidebarStructure,
}: {
  isInitialLoad: boolean;
  hasActiveHostFilter: boolean;
  groupMode: SidebarListMode;
  sidebarStructure: SidebarStructure;
}): boolean {
  if (isInitialLoad && !hasActiveHostFilter) return true;
  const demo = isDemoSession() || isIsolatedDemoPreview;
  return !demo && groupMode !== "status" && sidebarStructure === "loading";
}

// Live dev already shows its floating marker at lower right, so the sidebar omits that label.
const WATCH_THREAD_CAPABILITIES = { watch: true };
const RAW_DEV_BUILD_LABEL = process.env.EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL?.trim() || null;
const DEV_BUILD_LABEL = RAW_DEV_BUILD_LABEL === "Live dev" ? null : RAW_DEV_BUILD_LABEL;

interface SidebarSharedProps {
  theme: SidebarTheme;
  statusWidth: number;
  workspaceGroups: SidebarWorkspaceGroup[];
  projectIconTargets: SidebarProjectIconTarget[];
  pinnedGroups: PinnedSidebarGroups;
  projects: SidebarProjectEntry[];
  hasProjectsBeforeFilter: boolean;
  hasActiveProjectFilter: boolean;
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  isInitialLoad: boolean;
  isRevalidating: boolean;
  isManualRefresh: boolean;
  groupMode: SidebarListMode;
  sidebarStructure: SidebarStructure;
  collapsedProjectKeys: ReadonlySet<string>;
  shortcutIndexByWorkspaceKey: Map<string, number>;
  toggleProjectCollapsed: (projectViewKey: string) => void;
  handleRefresh: () => void;
  handleOpenProject: () => void;
  handleImportSession: () => void;
  handleSettings: () => void;
  labels: SidebarLabels;
  handleAddHost: () => void;
  handleOpenHostSettings: (serverId: string) => void;
}

interface SidebarLabels {
  addProject: string;
  hosts: string;
  settings: string;
  searchHosts: string;
  usage: string;
  closeSidebar: string;
  importSession: string;
}

interface MobileSidebarProps extends SidebarSharedProps {
  active: boolean;
  insetsTop: number;
  insetsBottom: number;
  closeSidebar: () => void;
}

interface DesktopSidebarProps extends SidebarSharedProps {
  insetsTop: number;
  active: boolean;
}

const LeftSidebarBase = memo(function LeftSidebarBase({
  active,
  theme,
  statusWidth,
}: {
  active: boolean;
  theme: Theme;
  statusWidth: number;
}) {
  useVortonCompatibilityCallout();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const isCompactLayout = useIsCompactFormFactor();
  const showMobileAgent = usePanelStore((state) => state.showMobileAgent);

  const {
    projects,
    hasProjectsBeforeFilter,
    resolvedProjectFilters,
    workspaceEntriesByKey,
    isInitialLoad,
    hasPendingHostLoad,
    hasAnyHydratedHost,
    hasAnyCachedSnapshot,
    isRevalidating,
    refreshAll,
    workspaceGroups,
    projectIconTargets,
    pinnedGroups,
    collapsedProjectKeys,
    toggleProjectCollapsed,
    groupMode,
    shortcutModel,
  } = useSidebarModel();
  const { shortcutIndexByWorkspaceKey } = shortcutModel;
  const sidebarStructure = useSidebarStructure();

  const [isManualRefresh, setIsManualRefresh] = useState(false);

  const handleRefresh = useCallback(() => {
    setIsManualRefresh(true);
    refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (!isRevalidating && isManualRefresh) {
      setIsManualRefresh(false);
    }
  }, [isRevalidating, isManualRefresh]);

  const openProjectPicker = useOpenAddProject();
  const { open: openImportSession, sheet: importSessionSheet } = useImportSession();

  const handleOpenProjectMobile = useCallback(() => {
    void openProjectPicker();
  }, [openProjectPicker]);

  const handleOpenProjectDesktop = useCallback(() => {
    void openProjectPicker();
  }, [openProjectPicker]);

  const handleSettingsMobile = useCallback(() => {
    showMobileAgent();
    router.push(buildSettingsRoute());
  }, [showMobileAgent]);

  const handleSettingsDesktop = useCallback(() => {
    router.push(buildSettingsRoute());
  }, []);

  const handleAddHostMobile = useAddHost();
  const handleAddHostDesktop = handleAddHostMobile;

  const handleOpenHostSettingsMobile = useCallback(
    (serverId: string) => {
      showMobileAgent();
      openHostOverview(serverId);
    },
    [showMobileAgent],
  );

  const handleOpenHostSettingsDesktop = useCallback((serverId: string) => {
    openHostOverview(serverId);
  }, []);

  const handleImportSessionMobile = useCallback(() => {
    openImportSession();
  }, [openImportSession]);

  const labels = useMemo(
    (): SidebarLabels => ({
      addProject: t("sidebar.actions.addProject"),
      hosts: t("sidebar.actions.hosts"),
      settings: t("sidebar.actions.settings"),
      searchHosts: t("sidebar.host.searchPlaceholder"),
      usage: t(builtinSidebarNavLabelKey("usage")),
      importSession: t("sidebar.actions.importSession"),
      closeSidebar: t("sidebar.actions.closeSidebar"),
    }),
    [t],
  );

  const showInitialSkeleton =
    isInitialLoad ||
    (hasPendingHostLoad === true && hasAnyHydratedHost === false && hasAnyCachedSnapshot !== true);

  const sharedProps = {
    theme,
    statusWidth,
    workspaceGroups,
    projectIconTargets,
    pinnedGroups,
    projects,
    hasProjectsBeforeFilter,
    hasActiveProjectFilter: resolvedProjectFilters.length > 0,
    workspaceEntriesByKey,
    isInitialLoad: showInitialSkeleton,
    isRevalidating,
    isManualRefresh,
    groupMode,
    sidebarStructure,
    collapsedProjectKeys,
    shortcutIndexByWorkspaceKey,
    toggleProjectCollapsed,
    handleRefresh,
    labels,
  };

  if (isCompactLayout) {
    return (
      <FolderSidebarHost structure={sidebarStructure} workspaceEntries={workspaceEntriesByKey}>
        <RetainedPanelActivity active={active}>
          <MobileSidebar
            {...sharedProps}
            active={active}
            insetsTop={insets.top}
            insetsBottom={insets.bottom}
            closeSidebar={showMobileAgent}
            handleOpenProject={handleOpenProjectMobile}
            handleImportSession={handleImportSessionMobile}
            handleSettings={handleSettingsMobile}
            handleAddHost={handleAddHostMobile}
            handleOpenHostSettings={handleOpenHostSettingsMobile}
          />
        </RetainedPanelActivity>
        {importSessionSheet}
      </FolderSidebarHost>
    );
  }

  return (
    <FolderSidebarHost structure={sidebarStructure} workspaceEntries={workspaceEntriesByKey}>
      <RetainedPanelActivity active={active}>
        <DesktopSidebar
          {...sharedProps}
          insetsTop={insets.top}
          active={active}
          handleOpenProject={handleOpenProjectDesktop}
          handleImportSession={openImportSession}
          handleSettings={handleSettingsDesktop}
          handleAddHost={handleAddHostDesktop}
          handleOpenHostSettings={handleOpenHostSettingsDesktop}
        />
      </RetainedPanelActivity>
      {importSessionSheet}
    </FolderSidebarHost>
  );
});

const ThemedLeftSidebar = withUnistyles(LeftSidebarBase);
const sidebarThemeMapping = (theme: Theme, runtime: { breakpoint?: string }) => ({
  theme,
  statusWidth: densityIconSize(runtime, "md"),
});
export function LeftSidebar({ active }: { active: boolean }) {
  return <ThemedLeftSidebar active={active} uniProps={sidebarThemeMapping} />;
}

/**
 * Toolbar icons in order. Full width: toggle, search, and scroll-to-top sit on the left, a gap,
 * then New and More on the right. A docked frame keeps navigation after the toggle, then search
 * and settings before More. The rail keeps search first, then schedules and history.
 */
function ToolbarOrder({
  rail,
  search,
  onExpand,
  history,
  schedules,
  newButton,
  settings,
  homePages,
}: {
  rail: boolean;
  /** Null where search sits beside the toggle instead. */
  search: ReactNode;
  onExpand?: () => void;
  history: ReactNode;
  schedules: ReactNode;
  newButton: ReactNode;
  settings: ReactNode;
  /** The Home bar's page icons, when Home links are icons; the rail stacks them after search. */
  homePages?: ReactNode;
}) {
  if (rail && homePages)
    return (
      <>
        {search}
        <SidebarRailTopIcons includeDashboard={false} onExpand={onExpand} />
        {homePages}
        {newButton}
      </>
    );
  if (rail)
    return (
      <>
        {search}
        <SidebarRailTopIcons onExpand={onExpand} />
        {schedules}
        {history}
        {newButton}
      </>
    );
  return (
    <>
      {history}
      {schedules}
      <View style={styles.footerGap} />
      {search}
      {newButton}
      {settings}
    </>
  );
}

function FooterIconButton({
  disabled = false,
  active = false,
  buttonRef,
  onPress,
  testID,
  label,
  icon: Icon,
  customIcon,
  state = null,
  iconSizeAdjustment = 0,
  shortcutKeys,
  alternateShortcutKeys,
  theme,
}: {
  disabled?: boolean;
  active?: boolean;
  onPress: () => void;
  testID: string;
  label: string;
  icon: LucideIcon;
  /** Optional custom icon element replacing the Lucide icon (e.g. Questions count bubble). */
  customIcon?: ReactNode;
  /** Optional attention dot shown on the icon corner (e.g. Questions needing attention). */
  state?: StatusBadgeVariant | null;
  /** Only for a glyph that reads larger than the others at the same size. */
  iconSizeAdjustment?: number;
  shortcutKeys?: ReturnType<typeof useShortcutKeys>;
  alternateShortcutKeys?: ReturnType<typeof useShortcutKeys>;
  theme: SidebarTheme;
  buttonRef?: RefObject<View | null>;
}) {
  const touch = useVortonTouch();
  const rail = useSidebarWidth() <= 96;
  const hairline = useIsHairlineAffordance();
  const accessibilityState = useMemo(() => ({ selected: active }), [active]);
  const isCompact = useIsCompactFormFactor();
  const iconSize = isCompact ? theme.iconSize.lg : theme.iconSize.md;
  // Hover is CSS, so the fill clears when a click moves the button out from under a resting
  // cursor. `:hover` outranks the selected fill, so the hover entries step aside while active.
  const hoverable = !active && !disabled;
  const buttonStyle = useMemo(
    () => [
      styles.footerIconButton,
      hairline && !rail && styles.footerIconButtonHairline,
      (touch || rail) && styles.touchIconButton,
      hoverable && styles.footerIconHoverable,
      hoverable && styles.footerIconTint,
      active && styles.activeIconButton,
    ],
    [touch, rail, hairline, active, hoverable],
  );
  // On web an idle glyph strokes with the button's CSS color, which brightens on hover.
  let iconColor = theme.colors.foregroundMuted;
  if (active) iconColor = theme.colors.foreground;
  else if (hoverable && isWeb) iconColor = "currentColor";
  const glyph = customIcon ?? (
    <Icon
      size={iconSize + iconSizeAdjustment}
      strokeWidth={theme.docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE}
      color={iconColor}
    />
  );

  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <Pressable
          ref={buttonRef}
          disabled={disabled}
          style={buttonStyle}
          testID={testID}
          nativeID={testID}
          collapsable={false}
          accessible
          accessibilityLabel={label}
          accessibilityRole="button"
          accessibilityState={accessibilityState}
          onPress={onPress}
        >
          {state ? (
            <View style={styles.toolbarIconWrap}>
              {glyph}
              <View style={styles.toolbarStateCutout} testID={`${testID}-dot`}>
                <View
                  style={[
                    styles.toolbarStateDot,
                    state === "success" && styles.toolbarStateSuccess,
                    state === "warning" && styles.toolbarStateWarning,
                    state === "error" && styles.toolbarStateError,
                  ]}
                />
              </View>
            </View>
          ) : (
            glyph
          )}
        </Pressable>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8} testID={`${testID}-tooltip`}>
        <IconTooltipContent
          label={label}
          shortcutKeys={shortcutKeys}
          alternateShortcutKeys={alternateShortcutKeys}
        />
      </TooltipContent>
    </Tooltip>
  );
}

function IconTooltipContent({
  label,
  shortcutKeys,
  alternateShortcutKeys,
}: {
  label: string;
  shortcutKeys?: ReturnType<typeof useShortcutKeys>;
  alternateShortcutKeys?: ReturnType<typeof useShortcutKeys>;
}) {
  return (
    <View style={styles.tooltipRow}>
      <Text style={styles.tooltipText}>{label}</Text>
      {shortcutKeys ? <Shortcut chord={shortcutKeys} /> : null}
      {shortcutKeys && alternateShortcutKeys ? <Text style={styles.tooltipText}>/</Text> : null}
      {alternateShortcutKeys ? <Shortcut chord={alternateShortcutKeys} /> : null}
    </View>
  );
}

/** `fit` is how many optional buttons fit; see `sidebarToolbarFit`. */
interface MenuNavigationVisibility {
  schedules: boolean;
  history: boolean;
}

const NO_MENU_PAGES: MenuNavigationVisibility = { schedules: false, history: false };

/**
 * Settings, always first so the rows below keep their place in every theme, then the pages the
 * toolbar has no room for. An open menu keeps the rows it opened with: hovering a theme below them previews it, and a row coming or going would slide that theme
 * out from under the pointer and end the preview.
 */
function MenuNavigation({
  visible,
  icons,
  settingsLabel,
  openSettings,
  openSchedules,
  openHistory,
}: {
  visible: MenuNavigationVisibility;
  icons: { settings: ReactElement; schedules: ReactElement; history: ReactElement };
  settingsLabel: string;
  openSettings: () => void;
  openSchedules: () => void;
  openHistory: () => void;
}) {
  const [shown] = useState(visible);
  return (
    <>
      <DropdownMenuItem testID="sidebar-settings" onSelect={openSettings} leading={icons.settings}>
        {settingsLabel}
      </DropdownMenuItem>
      {shown.schedules ? (
        <DropdownMenuItem onSelect={openSchedules} leading={icons.schedules}>
          Schedules
        </DropdownMenuItem>
      ) : null}
      {shown.history ? (
        <DropdownMenuItem onSelect={openHistory} leading={icons.history}>
          History
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuSeparator />
    </>
  );
}

function sidebarNavigationVisibility(input: {
  fit: number;
  rail: boolean;
  docked: boolean;
  homePanel: boolean;
  scrolled: boolean;
}) {
  if (input.docked) {
    return {
      showNew: false,
      showScrollToTop: false,
      scrollToTopFits: false,
      showQuestions: false,
      questionsFits: false,
      ...dockedNavigationVisibility(input),
    };
  }
  const floatingFit = resolveFloatingScrolledToolbarFit({
    extraSlots: input.fit,
    scrolled: input.scrolled,
  });
  // History and Schedules live as sidebar rows under Dashboard (and on the collapsed rail);
  // on a scrolled floating toolbar, Collapse/Search/More stay fixed while New, Questions, and
  // Scroll to top drop in that order when space runs out.
  return {
    showNew: !input.rail && floatingFit.showNew,
    showScrollToTop: !input.rail && floatingFit.showScrollToTop,
    scrollToTopFits: !input.rail && input.fit >= 1,
    showQuestions: !input.rail && floatingFit.showQuestions,
    questionsFits: !input.rail && input.fit >= 2,
    searchLeads: !input.rail,
    showHistory: input.rail,
    showSchedules: input.rail,
    showSettings: false,
    navigationRows: false,
    menuNavigation: NO_MENU_PAGES,
  };
}

/**
 * A docked frame keeps navigation in its toolbar: Schedules, History and Settings show as they
 * fit and the rest move to the menu, or to labelled rows once none fit. The Home bar always draws
 * its own pages, so with it they are neither toolbar buttons nor menu entries.
 */
function dockedNavigationVisibility({
  fit,
  rail,
  homePanel,
}: {
  fit: number;
  rail: boolean;
  homePanel: boolean;
}) {
  const navigationRows = !rail && fit === 0;
  const showSettings = !rail && fit >= SIDEBAR_TOOLBAR_OPTIONAL_BUTTONS;
  const pages = !rail && !homePanel;
  const showSchedules = pages && fit >= 1;
  const showHistory = pages && fit >= 2;
  return {
    searchLeads: false,
    showHistory: rail || showHistory,
    showSchedules: rail || showSchedules,
    showSettings,
    navigationRows,
    menuNavigation: {
      schedules: pages && !showSchedules && !navigationRows,
      history: pages && !showHistory && !navigationRows,
    },
  };
}

/**
 * Home links as icons: the three pages are icons beside the toggle instead of optional toolbar
 * buttons, and a page hidden in the sidebar items setting shows no icon.
 */
function useHomeLinkPages() {
  const homeLinks = useLayoutSetting("homeLinks");
  const { items: headerItems } = useSidebarNavItems("header");
  return useMemo(() => {
    const hiddenPages = new Set<HomePage>();
    for (const item of headerItems) {
      if (item.kind !== "builtin" || item.visible) continue;
      if (item.id === "history" || item.id === "schedules") hiddenPages.add(item.id);
    }
    return resolveHomeLinksParts({ homeLinks, hiddenPages });
  }, [headerItems, homeLinks]);
}

function useHomeBarLayout(input: {
  panel: boolean;
  rail: boolean;
  pageCount: number;
  initialWidth: number;
  windowInset: number;
  controlHeight: number;
  /** How many optional toolbar buttons fit: New (+) is the first, Settings the third when docked. */
  optionalFit: number;
}): { layout: HomeBarLayout | null; measure: (width: number) => void } {
  const { panel, initialWidth } = input;
  const touch = useVortonTouch();
  const docked = useIsDockedChrome();
  const spaced = useHomePagesSpaced();
  const latest = useRef(initialWidth);
  const [width, setWidth] = useState(() => Math.round(initialWidth));
  const measure = useCallback(
    (measured: number) => {
      latest.current = measured;
      if (panel) setWidth(Math.round(measured));
    },
    [panel],
  );
  useEffect(() => {
    if (panel) setWidth(Math.round(latest.current));
  }, [panel]);
  if (!panel) return { layout: null, measure };
  const layout = resolveHomeBarLayout({
    rail: input.rail,
    touch,
    pageCount: input.pageCount,
    width,
    windowInset: input.windowInset,
    buttonSize: touch ? SIDEBAR_TOUCH_CONTROL_HEIGHT : input.controlHeight,
    buttonGap: spaced ? SIDEBAR_TOOLBAR_HAIRLINE_GAP : 0,
    showSettings:
      !input.rail && input.optionalFit >= (docked ? SIDEBAR_TOOLBAR_OPTIONAL_BUTTONS : 1),
    allowMultiRow: docked,
  });
  return { layout, measure };
}

/**
 * Where the lists that span every project sit. A floating frame scrolls them, pins included, with
 * the list. A docked frame holds them in a fixed panel of its upper box, or in the footer while
 * Home links are rows, and keeps pins with the list (see useSidebarPinsPlace); its phone sheet has
 * one box, so there the panel scrolls too.
 */
function useSidebarGlobalsPlacement() {
  const docked = useIsDockedChrome();
  const homePanel = useLayoutSetting("homeLinks") === "icons";
  return {
    fixedPanel: docked && homePanel,
    footerGlobals: docked && !homePanel,
  };
}

/** Framed hairline buttons are spaced apart on pointer layouts; touch targets need no gap. */
function useHomePagesSpaced(): boolean {
  const touch = useVortonTouch();
  return useIsHairlineAffordance() && !touch;
}

/** The Home bar's page icons, in order: Dashboard, History, Schedules. */
function HomePageIcons({
  pages,
  openHistory,
  openSchedules,
  theme,
  onBeforeNavigate,
}: {
  pages: readonly HomePage[];
  openHistory: () => void;
  openSchedules: () => void;
  theme: SidebarTheme;
  onBeforeNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const openDashboard = useCallback(() => {
    onBeforeNavigate?.();
    router.navigate("/dashboard");
  }, [onBeforeNavigate]);
  const buttons = {
    dashboard: {
      testID: "sidebar-dashboard",
      icon: LayoutDashboard,
      onPress: openDashboard,
      active: pathname === "/dashboard",
      label: "Dashboard",
    },
    history: {
      testID: "sidebar-sessions",
      icon: History,
      onPress: openHistory,
      active: pathname.includes("/sessions"),
      label: t(builtinSidebarNavLabelKey("history")),
    },
    schedules: {
      testID: "sidebar-schedules",
      icon: CalendarClock,
      onPress: openSchedules,
      active: pathname.includes("/schedules"),
      label: t(builtinSidebarNavLabelKey("schedules")),
    },
  } satisfies Record<HomePage, object>;
  return (
    <>
      {pages.map((page) => (
        <FooterIconButton key={page} theme={theme} {...buttons[page]} />
      ))}
    </>
  );
}

/** The toggle, search, scroll-to-top, questions, and Home bar's page icons while they fit. */
function ToolbarLeading({
  toggle,
  search,
  scrollToTopButton,
  questionsButton,
  homePages,
  layout,
}: {
  toggle: ReactNode;
  search: ReactNode;
  scrollToTopButton: ReactNode;
  questionsButton: ReactNode;
  homePages: ReactNode;
  layout: HomeBarLayout | null;
}) {
  const spaced = useHomePagesSpaced();
  const inlinePages = layout?.placement === "inline" && Boolean(homePages);
  return (
    <View
      style={spaced ? styles.homePagesSpaced : styles.homePages}
      testID={inlinePages ? "home-pages-inline" : undefined}
    >
      {toggle}
      {search}
      {scrollToTopButton}
      {questionsButton}
      {inlinePages ? homePages : null}
    </View>
  );
}

/** The Home bar's page icons on a row of their own, where they do not fit beside the toggle. */
function HomePagesBelow({
  homePages,
  layout,
}: {
  homePages: ReactNode;
  layout: HomeBarLayout | null;
}) {
  const spaced = useHomePagesSpaced();
  if (layout?.placement !== "below") return null;
  return (
    <View style={spaced ? styles.homePagesSpaced : styles.homePages} testID="home-pages-below">
      {homePages}
    </View>
  );
}

/** Labelled rows for a docked toolbar too narrow for any optional button. */
function NarrowNavigation({
  pages,
  openSchedules,
  openHistory,
  handleSettings,
}: {
  /** False while the Home bar draws the pages itself. */
  pages: boolean;
  openSchedules: () => void;
  openHistory: () => void;
  handleSettings: () => void;
}) {
  return (
    <View style={styles.narrowNavigation}>
      {pages ? (
        <Button
          variant="ghost"
          leftIcon={CalendarClock}
          onPress={openSchedules}
          style={styles.narrowNavigationRow}
        >
          Schedules
        </Button>
      ) : null}
      {pages ? (
        <Button
          variant="ghost"
          leftIcon={History}
          onPress={openHistory}
          style={styles.narrowNavigationRow}
        >
          History
        </Button>
      ) : null}
      <Button
        variant="ghost"
        leftIcon={Settings}
        onPress={handleSettings}
        style={styles.narrowNavigationRow}
      >
        Settings
      </Button>
    </View>
  );
}

/** The quiet mark at the centre of the Home bar; it takes no pointer events and no reading order. */
function HomeBarCenterMark({ layout, color }: { layout: HomeBarLayout | null; color: string }) {
  if (!layout?.centerMark) return null;
  return (
    <View
      pointerEvents="none"
      style={styles.homeCenterMark}
      testID="home-bar-center-mark"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <VorteoMarkIcon size={17} color={color} opacity={0.72} />
    </View>
  );
}

/** Room the toolbar leaves for the window's traffic lights when it sits beside them, and how many
 * optional buttons fit in what remains. */
const NOT_BESIDE_WINDOW = { inset: 0, fit: Infinity };
export const SidebarToolbarBesideWindow = createContext<{ inset: number; fit: number }>(
  NOT_BESIDE_WINDOW,
);

/** The rail's Expand button; disabled, saying why, where the window forces the rail. */
function RailExpandButton({ onExpand, theme }: { onExpand: () => void; theme: SidebarTheme }) {
  const canExpand = useContext(SidebarCanExpandContext);
  return (
    <FooterIconButton
      icon={PanelLeftOpen}
      onPress={onExpand}
      disabled={!canExpand}
      label={canExpand ? "Expand sidebar" : SIDEBAR_EXPAND_NEEDS_ROOM}
      testID="sidebar-expand"
      theme={theme}
    />
  );
}

const TOOLBAR_SCROLL_FADE_MS = 180;
const SCROLLED_FADE_WEB_STYLE = inlineUnistylesStyle({
  transitionProperty: "opacity",
  transitionDuration: `${TOOLBAR_SCROLL_FADE_MS}ms`,
  transitionTimingFunction: "ease-out",
} as unknown as Record<string, unknown>);

/**
 * Smoothly fades scrolled-only toolbar buttons (Scroll to top, Questions) in on scroll and back
 * out at the top. Drops immediately when `fits` is false so narrow sidebars never overlap.
 */
function ScrolledToolbarFadeSlot({
  fits,
  shown,
  testID,
  children,
}: {
  fits: boolean;
  shown: boolean;
  testID?: string;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(fits && shown);
  const [revealed, setRevealed] = useState(false);
  const opacityRef = useRef<RNAnimated.Value | null>(null);
  if (opacityRef.current === null) opacityRef.current = new RNAnimated.Value(0);
  const opacity = opacityRef.current;

  useEffect(() => {
    if (!fits) {
      setRevealed(false);
      setMounted(false);
      opacity.setValue(0);
      return;
    }
    if (shown) {
      setMounted(true);
      if (isWeb) {
        let innerFrame = 0;
        const outerFrame = requestAnimationFrame(() => {
          innerFrame = requestAnimationFrame(() => setRevealed(true));
        });
        return () => {
          cancelAnimationFrame(outerFrame);
          if (innerFrame) cancelAnimationFrame(innerFrame);
        };
      }
      RNAnimated.timing(opacity, {
        toValue: 1,
        duration: TOOLBAR_SCROLL_FADE_MS,
        useNativeDriver: true,
      }).start();
      return;
    }
    if (!mounted) return;
    if (isWeb) {
      setRevealed(false);
      const timer = setTimeout(() => setMounted(false), TOOLBAR_SCROLL_FADE_MS);
      return () => clearTimeout(timer);
    }
    RNAnimated.timing(opacity, {
      toValue: 0,
      duration: TOOLBAR_SCROLL_FADE_MS,
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished) setMounted(false);
    });
  }, [fits, mounted, opacity, shown]);

  if (!fits || !mounted) return null;
  if (isWeb) {
    return (
      <View
        testID={testID}
        pointerEvents={shown ? "auto" : "none"}
        aria-hidden={!shown || undefined}
        style={[
          styles.scrolledFadeSlot,
          SCROLLED_FADE_WEB_STYLE,
          revealed ? styles.scrolledFadeVisible : styles.scrolledFadeHidden,
        ]}
      >
        {children}
      </View>
    );
  }
  return (
    <RNAnimated.View
      testID={testID}
      pointerEvents={shown ? "auto" : "none"}
      style={[styles.scrolledFadeSlot, { opacity }]}
    >
      {children}
    </RNAnimated.View>
  );
}

/**
 * Returns a scrolled floating sidebar to its top; fades in on scroll and drops cleanly when narrow.
 */
function useScrollToTopButton(fits: boolean, scrolled: boolean, theme: SidebarTheme) {
  const scrollToTop = useSidebarScrollTop((state) => state.scrollToTop);
  const shown = scrolled && Boolean(scrollToTop);
  const button = useMemo(
    () =>
      scrollToTop ? (
        <FooterIconButton
          icon={ChevronsUp}
          onPress={scrollToTop}
          label="Scroll sidebar to top"
          testID="sidebar-scroll-to-top"
          theme={theme}
        />
      ) : null,
    [scrollToTop, theme],
  );
  return (
    <ScrolledToolbarFadeSlot
      fits={fits && Boolean(scrollToTop)}
      shown={shown}
      testID="sidebar-scroll-to-top-fade"
    >
      {button}
    </ScrolledToolbarFadeSlot>
  );
}

function formatToolbarQuestionsLabel(count: number, postponed: number, fault: boolean): string {
  const parts: string[] = [];
  if (count > 0) parts.push(`${count} open`);
  if (postponed > 0) parts.push(`${postponed} postponed`);
  if (fault) parts.push("needs attention");
  return parts.length > 0 ? `Questions · ${parts.join(" · ")}` : "Questions";
}

/**
 * Keeps Questions one click away in the top toolbar once a floating sidebar scrolls down,
 * fading in smoothly without hiding or scrolling the list.
 */
function useToolbarQuestionsButton(fits: boolean, scrolled: boolean, theme: SidebarTheme) {
  const questions = useGlobalQuestionsSummary();
  const active = useQuestionFocusRequest((state) => state.open);
  const isCompact = useIsCompactFormFactor();
  const iconSize = isCompact ? theme.iconSize.lg : theme.iconSize.md;
  const openQuestions = useCallback(() => {
    if (openGlobalCardModal("globalQuestions")) return;
    requestGlobalQuestionsModal();
  }, []);
  const label = formatToolbarQuestionsLabel(questions.count, questions.postponed, questions.fault);
  let iconColor = theme.colors.foregroundMuted;
  if (active) iconColor = theme.colors.foreground;
  else if (isWeb) iconColor = "currentColor";
  const customIcon = useMemo(() => {
    if (questions.count <= 0) return undefined;
    return (
      <QuestionsBubbleIcon
        count={questions.count}
        size={iconSize + 2}
        strokeWidth={SIDEBAR_UNIFIED_BUBBLE_STROKE}
        color={iconColor}
        countTestID="sidebar-toolbar-questions-count"
      />
    );
  }, [iconColor, iconSize, questions.count]);
  const button = useMemo(
    () => (
      <FooterIconButton
        icon={MessageCircleCheck}
        customIcon={customIcon}
        active={active}
        state={questions.state}
        onPress={openQuestions}
        label={label}
        testID="sidebar-toolbar-questions"
        theme={theme}
      />
    ),
    [active, customIcon, label, openQuestions, questions.state, theme],
  );
  return (
    <ScrolledToolbarFadeSlot fits={fits} shown={scrolled} testID="sidebar-toolbar-questions-fade">
      {button}
    </ScrolledToolbarFadeSlot>
  );
}

export function SidebarToolbar({
  handleAddHost,
  rail = false,
  railFooter,
  onExpand,
  theme,
  handleOpenProject,
  handleSettings,
  labels,
  onBeforeNavigate,
}: {
  rail?: boolean;
  railFooter?: boolean;
  onExpand?: () => void;
  handleImportSession: () => void;
  theme: SidebarTheme;
  handleOpenProject: () => void;
  handleSettings: () => void;
  labels: {
    addProject: string;
    hosts: string;
    settings: string;
    searchHosts: string;
    usage: string;
    importSession: string;
  };
  handleAddHost: () => void;
  handleOpenHostSettings: (serverId: string) => void;
  onBeforeNavigate?: () => void;
}) {
  const handleNewWorkspace = useOpenNewWorkspace(onBeforeNavigate);
  // Beside the traffic lights the toolbar loses their width, so fewer optional buttons fit.
  const besideWindow = useContext(SidebarToolbarBesideWindow);
  const handleNewFolder = useSidebarNewFolderAction();
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  // Search opens above the compact sidebar and leaves it in place, so canceling returns to it
  // (upstream #7693). Choosing a result reveals its destination when navigation commits.
  const handleSearch = useCallback(() => {
    setCommandCenterOpen(true);
  }, [setCommandCenterOpen]);

  const settingsKeys = useShortcutKeys("toggle-settings");
  const searchKeys = useShortcutKeys("toggle-command-center");
  const alternateSearchKeys = useShortcutKeys("toggle-command-center-alternate");
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const { t } = useTranslation();

  // View preferences live in this menu, under Appearance, so one visit changes several.
  const display = useSidebarDisplayPreferenceSection();

  const pathname = usePathname();
  const touch = useVortonTouch();
  const home = useHomeLinkPages();
  const homePanel = home.globals === "panel";
  const openHistory = useCallback(() => {
    onBeforeNavigate?.();
    router.push(buildSessionsRoute());
  }, [onBeforeNavigate]);
  const openSchedules = useCallback(() => {
    onBeforeNavigate?.();
    router.push(buildSchedulesRoute());
  }, [onBeforeNavigate]);
  const openAddHost = useCallback(() => {
    onBeforeNavigate?.();
    handleAddHost();
  }, [onBeforeNavigate, handleAddHost]);
  const openSetupGuide = useOpenVorteoSetupGuide();
  const capabilitiesReview = useThreadCapabilitiesReview(WATCH_THREAD_CAPABILITIES);
  const menuIcons = useMemo(
    () => ({
      settings: <Settings size={16} color={theme.colors.foregroundMuted} />,
      schedules: <CalendarClock size={16} color={theme.colors.foregroundMuted} />,
      history: <History size={16} color={theme.colors.foregroundMuted} />,
      host: <Link2 size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />,
      project: <FolderPlus size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />,
      workspace: <Plus size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />,
      folder: <Folder size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />,
      expandAll: <ChevronsUpDown size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />,
      collapseAll: <ChevronsDownUp size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />,
    }),
    [theme.iconSize.sm, theme.colors.foregroundMuted],
  );
  const folderCollapseAll = useFolderCollapseAllState();
  const { projects: sidebarProjects, workspaceGroups, groupMode } = useSidebarModel();
  // The menu folds the rows of the chosen list.
  const openThreads = useOpenThreadSection();
  const activeThreadsOpen = useHasThreadSections() && openThreads === "active";
  const foldsGroups = activeThreadsOpen || groupMode === "recent";
  const collapsedGroupKeys = useSidebarCollapsedSectionsStore(
    (state) => state.collapsedWorkspaceGroupKeys,
  );
  const setAllGroupsCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.setAllWorkspaceGroupsCollapsed,
  );
  const collapsedProjectKeys = useSidebarCollapsedSectionsStore(
    (state) => state.collapsedProjectKeys,
  );
  const setAllProjectsCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.setAllProjectsCollapsed,
  );
  const collapseAllAction = useMemo(() => {
    if (foldsGroups) {
      const keys = workspaceGroups.map((group) => group.key);
      if (keys.length === 0) return null;
      const anyExpanded = keys.some((key) => !collapsedGroupKeys.has(key));
      return { anyExpanded, onSelect: () => setAllGroupsCollapsed(keys, anyExpanded) };
    }
    if (folderCollapseAll.collapsibleFolderIds.length > 0 && folderCollapseAll.setAllCollapsed) {
      const nextCollapsed = folderCollapseAll.anyExpanded;
      const run = folderCollapseAll.setAllCollapsed;
      return {
        anyExpanded: nextCollapsed,
        onSelect: () => run(nextCollapsed),
      };
    }
    const collapsibleProjectKeys = sidebarProjects
      .filter((project) => project.workspaces.length > 0)
      .map((project) => project.viewKey);
    if (collapsibleProjectKeys.length === 0) return null;
    const anyExpanded = collapsibleProjectKeys.some((key) => !collapsedProjectKeys.has(key));
    return {
      anyExpanded,
      onSelect: () => {
        setAllProjectsCollapsed(collapsibleProjectKeys, anyExpanded);
        if (anyExpanded) {
          useSidebarThreadFoldStore.getState().clearAllWorkspaceThreads();
        }
      },
    };
  }, [
    foldsGroups,
    collapsedGroupKeys,
    setAllGroupsCollapsed,
    workspaceGroups,
    collapsedProjectKeys,
    folderCollapseAll.anyExpanded,
    folderCollapseAll.collapsibleFolderIds.length,
    folderCollapseAll.setAllCollapsed,
    setAllProjectsCollapsed,
    sidebarProjects,
  ]);
  const width = useSidebarWidth();
  const hairline = useIsHairlineAffordance();
  const docked = useIsDockedChrome();
  const scrolled = useSidebarScrollTop((state) => state.scrolled);
  // Start from the panel width so the first frame is close, then follow the toolbar's real width.
  // Only the fitting button count is stored, so dragging rerenders when a button appears or hides.
  const toolbarButtonSize = sidebarToolbarButtonSize({
    touch,
    controlHeight: theme.shape.sidebarControlHeight,
    hairline,
  });
  const toolbarWidth = useRef(width - SIDEBAR_TOOLBAR_GROUP_GAP * 2);
  const [fit, setFit] = useState(() =>
    sidebarToolbarFit({
      availableWidth: toolbarWidth.current,
      buttonSize: toolbarButtonSize,
    }),
  );
  const { layout: homeBar, measure: measureHomeBar } = useHomeBarLayout({
    panel: homePanel,
    rail,
    pageCount: home.pageIcons.length,
    initialWidth: toolbarWidth.current,
    windowInset: besideWindow.inset,
    controlHeight: theme.shape.sidebarControlHeight,
    optionalFit: Math.min(fit, besideWindow.fit),
  });
  const measureToolbar = useCallback(
    (event: LayoutChangeEvent) => {
      toolbarWidth.current = event.nativeEvent.layout.width;
      setFit(
        sidebarToolbarFit({
          availableWidth: toolbarWidth.current,
          buttonSize: toolbarButtonSize,
        }),
      );
      measureHomeBar(toolbarWidth.current);
    },
    [measureHomeBar, toolbarButtonSize],
  );
  // An appearance change resizes the buttons without resizing the toolbar.
  useEffect(() => {
    setFit(
      sidebarToolbarFit({
        availableWidth: toolbarWidth.current,
        buttonSize: toolbarButtonSize,
      }),
    );
  }, [toolbarButtonSize]);
  const visibleFit = Math.min(fit, besideWindow.fit);
  const {
    showNew,
    showScrollToTop,
    scrollToTopFits,
    showQuestions,
    questionsFits,
    searchLeads,
    showHistory,
    showSchedules,
    showSettings,
    navigationRows,
    menuNavigation,
  } = useMemo(
    () => sidebarNavigationVisibility({ fit: visibleFit, rail, docked, homePanel, scrolled }),
    [docked, homePanel, rail, scrolled, visibleFit],
  );
  const moreStyle = useCallback(
    ({ pressed }: { pressed: boolean }) => [
      styles.footerIconButton,
      hairline && !rail && styles.footerIconButtonHairline,
      (touch || rail) && styles.touchIconButton,
      styles.footerIconHoverable,
      pressed && styles.hoveredIconButton,
    ],
    [touch, rail, hairline],
  );
  const more = useMemo(
    () => (
      <View>
        {display.modal}
        {capabilitiesReview.modal}
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger
                style={moreStyle}
                accessibilityLabel="More sidebar actions"
                accessibilityRole="button"
                testID="sidebar-footer-overflow"
              >
                <MoreVertical
                  size={theme.iconSize.md}
                  strokeWidth={theme.docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE}
                  color={theme.colors.foregroundMuted}
                />
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent side={rail ? "right" : "bottom"}>
              <IconTooltipContent label="More sidebar actions" />
            </TooltipContent>
          </Tooltip>
          <DropdownMenuContent
            side={rail ? "right" : "bottom"}
            align="start"
            width={360}
            pages={display.pages}
          >
            <MenuNavigation
              visible={menuNavigation}
              icons={menuIcons}
              settingsLabel={labels.settings}
              openSettings={handleSettings}
              openSchedules={openSchedules}
              openHistory={openHistory}
            />
            <DropdownMenuLabel>Thread</DropdownMenuLabel>
            <DropdownMenuItem
              testID="sidebar-add-project"
              onSelect={handleOpenProject}
              leading={menuIcons.project}
            >
              {labels.addProject}
            </DropdownMenuItem>
            <DropdownMenuItem
              testID="sidebar-global-new-workspace"
              onSelect={handleNewWorkspace}
              leading={menuIcons.workspace}
            >
              {t("sidebar.actions.newWorkspace")}
            </DropdownMenuItem>
            {handleNewFolder ? (
              <DropdownMenuItem
                testID="sidebar-new-folder"
                onSelect={handleNewFolder}
                leading={menuIcons.folder}
              >
                {t("sidebar.folders.actions.newFolder")}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              testID="sidebar-add-host"
              onSelect={openAddHost}
              leading={menuIcons.host}
            >
              {t("settings.addHost")}
            </DropdownMenuItem>
            {openSetupGuide ? (
              <DropdownMenuItem
                testID="sidebar-setup-guide"
                onSelect={openSetupGuide}
                leading={menuIcons.settings}
              >
                {t("vorteoSetup.reopen")}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              testID="sidebar-review-thread-capabilities"
              onSelect={capabilitiesReview.open}
              leading={menuIcons.settings}
            >
              {capabilitiesReview.missingCount > 0
                ? `Review thread capabilities… (${capabilitiesReview.missingCount} missing nodes)`
                : "Review thread capabilities…"}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Appearance</DropdownMenuLabel>
            <View style={styles.themeMenu}>
              <SidebarThemePicker />
            </View>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>View</DropdownMenuLabel>
            {collapseAllAction ? (
              <DropdownMenuItem
                testID="sidebar-toggle-collapse-all"
                closeOnSelect={false}
                onSelect={collapseAllAction.onSelect}
                leading={
                  collapseAllAction.anyExpanded ? menuIcons.collapseAll : menuIcons.expandAll
                }
              >
                {collapseAllAction.anyExpanded ? "Collapse all" : "Expand all"}
              </DropdownMenuItem>
            ) : null}
            {display.rows}
          </DropdownMenuContent>
        </DropdownMenu>
      </View>
    ),
    [
      display,
      rail,
      theme,
      handleSettings,
      moreStyle,
      menuNavigation,
      openSchedules,
      openHistory,
      handleOpenProject,
      openAddHost,
      openSetupGuide,
      capabilitiesReview,
      handleNewWorkspace,
      handleNewFolder,
      labels.addProject,
      labels.settings,
      t,
      menuIcons,
      collapseAllAction,
    ],
  );
  const history = (
    <FooterIconButton
      testID="sidebar-sessions"
      icon={History}
      onPress={openHistory}
      active={pathname.includes("/sessions")}
      label={t(builtinSidebarNavLabelKey("history"))}
      theme={theme}
    />
  );
  const schedules = (
    <FooterIconButton
      testID="sidebar-schedules"
      icon={CalendarClock}
      onPress={openSchedules}
      active={pathname.includes("/schedules")}
      label={t(builtinSidebarNavLabelKey("schedules"))}
      theme={theme}
    />
  );
  const search = useMemo(
    () => (
      <FooterIconButton
        icon={Search}
        onPress={handleSearch}
        label={t("sidebar.sections.search")}
        shortcutKeys={searchKeys}
        alternateShortcutKeys={alternateSearchKeys}
        testID="sidebar-search"
        theme={theme}
      />
    ),
    [alternateSearchKeys, handleSearch, searchKeys, t, theme],
  );

  const settingsButton = useMemo(
    () => (
      <FooterIconButton
        onPress={handleSettings}
        testID="sidebar-settings"
        label={labels.settings}
        icon={Settings}
        shortcutKeys={settingsKeys}
        theme={theme}
      />
    ),
    [handleSettings, labels.settings, settingsKeys, theme],
  );
  const newButton = useMemo(() => {
    if (!handleNewFolder) {
      return (
        <FooterIconButton
          onPress={handleNewWorkspace}
          testID="folder-sidebar-new-top"
          label={NEW_THREAD_LABEL}
          icon={Plus}
          theme={theme}
        />
      );
    }
    return (
      <DropdownMenu compactMode="sheet" open={newMenuOpen} onOpenChange={setNewMenuOpen}>
        <Tooltip delayDuration={300} enabledOnDesktop={!newMenuOpen} enabledOnMobile={false}>
          <TooltipTrigger asChild passive>
            <DropdownMenuTrigger
              style={moreStyle}
              accessibilityLabel={NEW_LABEL}
              accessibilityRole="button"
              testID="folder-sidebar-new-top"
            >
              <Plus
                size={theme.iconSize.md}
                strokeWidth={theme.docked ? undefined : SIDEBAR_UNIFIED_ICON_STROKE}
                color={theme.colors.foregroundMuted}
              />
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side={rail ? "right" : "bottom"}>
            <IconTooltipContent label={NEW_LABEL} />
          </TooltipContent>
        </Tooltip>
        <DropdownMenuContent
          side={rail ? "right" : "bottom"}
          align="end"
          width={220}
          sheetTitle={NEW_LABEL}
        >
          <DropdownMenuItem
            onSelect={handleNewWorkspace}
            leading={menuIcons.workspace}
            testID="folder-sidebar-new-top-thread"
          >
            {NEW_THREAD_LABEL}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={handleNewFolder}
            leading={menuIcons.folder}
            testID="folder-sidebar-new-top-folder"
          >
            {NEW_FOLDER_LABEL}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }, [
    handleNewFolder,
    handleNewWorkspace,
    menuIcons.folder,
    menuIcons.workspace,
    moreStyle,
    newMenuOpen,
    rail,
    theme,
  ]);

  const homePages = useMemo(
    () =>
      homePanel ? (
        <HomePageIcons
          pages={home.pageIcons}
          openHistory={openHistory}
          openSchedules={openSchedules}
          theme={theme}
          onBeforeNavigate={onBeforeNavigate}
        />
      ) : null,
    [home.pageIcons, homePanel, onBeforeNavigate, openHistory, openSchedules, theme],
  );
  const toggleStyle = useMemo(
    () => [
      styles.footerIconButton,
      hairline && styles.footerIconButtonHairline,
      touch && styles.touchIconButton,
    ],
    [hairline, touch],
  );
  const toggle = useMemo(
    () => <SidebarMenuToggle insideSidebar testID="sidebar-collapse" style={toggleStyle} />,
    [toggleStyle],
  );
  const scrollToTopButton = useScrollToTopButton(scrollToTopFits, showScrollToTop, theme);
  const questionsButton = useToolbarQuestionsButton(questionsFits, showQuestions, theme);
  if (railFooter) return more;
  return (
    <>
      <View
        style={
          rail
            ? styles.railToolbar
            : [
                styles.sidebarFooter,
                styles.sidebarToolbar,
                hairlineToolbarStyle(hairline, touch),
                touch && styles.touchToolbar,
                inlineUnistylesStyle({ paddingLeft: besideWindow.inset }),
              ]
        }
        testID="sidebar-toolbar"
        onLayout={rail ? undefined : measureToolbar}
      >
        <HomeBarCenterMark layout={homeBar} color={theme.colors.foregroundExtraMuted} />
        <IconButtonChromeProvider value={rail ? "default" : "sidebar"}>
          {rail && onExpand ? (
            <RailExpandButton onExpand={onExpand} theme={theme} />
          ) : (
            <ToolbarLeading
              toggle={toggle}
              search={searchLeads ? search : null}
              scrollToTopButton={scrollToTopButton}
              questionsButton={questionsButton}
              homePages={homePages}
              layout={homeBar}
            />
          )}
          <ToolbarOrder
            rail={rail}
            search={searchLeads ? null : search}
            onExpand={onExpand}
            history={showHistory ? history : null}
            schedules={showSchedules ? schedules : null}
            newButton={showNew ? newButton : null}
            settings={showSettings ? settingsButton : null}
            homePages={homePages}
          />
          {!rail ? more : null}
        </IconButtonChromeProvider>
        {!rail ? <SidebarSeparator edge="bottom" testID="sidebar-toolbar-divider" /> : null}
      </View>
      <HomePagesBelow homePages={homePages} layout={homeBar} />
      {navigationRows ? (
        <NarrowNavigation
          pages={!homePanel}
          openSchedules={openSchedules}
          openHistory={openHistory}
          handleSettings={handleSettings}
        />
      ) : null}
    </>
  );
}

function MobileSidebar({
  active,
  theme,
  statusWidth,
  workspaceGroups,
  projectIconTargets,
  pinnedGroups,
  projects,
  hasProjectsBeforeFilter,
  hasActiveProjectFilter,
  workspaceEntriesByKey,
  isInitialLoad,
  isRevalidating,
  isManualRefresh,
  groupMode,
  sidebarStructure,
  collapsedProjectKeys,
  shortcutIndexByWorkspaceKey,
  toggleProjectCollapsed,
  handleRefresh,
  handleOpenProject,
  handleImportSession,
  handleSettings,
  labels,
  handleAddHost,
  handleOpenHostSettings,
  insetsTop,
  insetsBottom,
  closeSidebar,
}: MobileSidebarProps) {
  const touch = useVortonTouch();
  const hasActiveHostFilter = useSidebarViewStore((state) => state.hostFilters.length > 0);
  const {
    gesture: closeGesture,
    gestureRef: closeGestureRef,
    edgeRef,
  } = useCloseAgentListGesture();

  const handleWorkspacePress = useCallback(() => {
    closeSidebar();
  }, [closeSidebar]);

  const { inset: spacingInset, onLayout: onPanelLayout } = usePanelSpacing();
  const mobileSidebarInsetStyle = useMemo(
    () => ({
      paddingTop: insetsTop,
      // The footer already supplies 12px. Use one 16px mobile edge margin
      // instead of stacking a second empty safe-area strip beneath it.
      paddingBottom: touch ? theme.spacing[1] : insetsBottom,
      backgroundColor: theme.colors.surfaceSidebar,
    }),
    [insetsTop, insetsBottom, theme.colors.surfaceSidebar, theme.spacing, touch],
  );

  // The compact header's toolbar surface runs from the screen edge, safe area included, to the
  // toolbar's divider, so the open sidebar's top bar matches the header it replaces.
  const toolbarBandStyle = useMemo(
    () => [
      styles.mobileToolbarBand,
      inlineUnistylesStyle({
        height:
          insetsTop +
          spacingInset +
          (touch ? SIDEBAR_TOUCH_CONTROL_HEIGHT : theme.shape.sidebarControlHeight) +
          theme.spacing[1],
      }),
    ],
    [insetsTop, spacingInset, touch, theme.spacing, theme.shape.sidebarControlHeight],
  );

  const placement = useSidebarGlobalsPlacement();
  const threadSections = useHasThreadSections();
  const pinsPlace = useSidebarPinsPlace(sidebarStructure, groupMode);
  const navigation = useMemo(
    () =>
      placement.footerGlobals ? (
        <SidebarNavRows style={styles.scrollingNavGroup} onBeforeNavigate={closeSidebar} />
      ) : (
        <>
          <View
            style={[
              styles.scrollingNavGroup,
              threadSections && styles.scrollingNavGroupFlushBottom,
            ]}
            onLayout={threadSections ? reportScrollingTopBlock : undefined}
            testID="home-globals-panel"
          >
            <SidebarNavRows onBeforeNavigate={closeSidebar} />
            <SidebarGlobalCards onBeforeNavigate={closeSidebar} />
          </View>
          {threadSections ? <ThreadSectionHeading /> : null}
        </>
      ),
    [closeSidebar, placement.footerGlobals, threadSections],
  );
  useEffect(() => () => reportSidebarTopBlockEnd(0), []);
  const listTop = useSidebarListTop({
    place: pinsPlace,
    groupMode,
    navigation,
    onBeforeNavigate: closeSidebar,
  });
  const [mobileSidebarHeight, setMobileSidebarHeight] = useState<number | null>(null);
  const { width: mobileWindowWidth } = useWindowDimensions();
  const [mobileSidebarWidth, setMobileSidebarWidth] = useState(() =>
    sidebarPresentationWidth(mobileWindowWidth),
  );
  const handleMobilePanelLayout = useCallback(
    (event: LayoutChangeEvent) => {
      onPanelLayout(event);
      const { height, width } = event.nativeEvent.layout;
      const next = Math.round(height);
      if (next > 0) setMobileSidebarHeight((current) => (current === next ? current : next));
      if (width > 0) setMobileSidebarWidth(sidebarPresentationWidth(width));
    },
    [onPanelLayout],
  );
  const toolbar = (
    <SidebarToolbar
      onBeforeNavigate={closeSidebar}
      theme={theme}
      handleOpenProject={handleOpenProject}
      handleImportSession={handleImportSession}
      handleSettings={handleSettings}
      labels={labels}
      handleAddHost={handleAddHost}
      handleOpenHostSettings={handleOpenHostSettings}
    />
  );
  const mobileSkeleton = (
    <>
      {navigation}
      <SidebarAgentListSkeleton />
    </>
  );
  const mobileWorkspaceList = (top: ReactElement | undefined) => (
    <FolderSidebarSwitch
      structure={sidebarStructure}
      groupMode={groupMode}
      workspaceEntries={workspaceEntriesByKey}
      projects={projects}
      listTopComponent={top}
      onBeforeNavigate={closeSidebar}
    >
      <SidebarWorkspaceList
        collapsedProjectKeys={collapsedProjectKeys}
        onToggleProjectCollapsed={toggleProjectCollapsed}
        shortcutIndexByWorkspaceKey={shortcutIndexByWorkspaceKey}
        groupMode={groupMode}
        workspaceGroups={workspaceGroups}
        projectIconTargets={projectIconTargets}
        pinnedGroups={pinnedGroups}
        projects={projects}
        hasProjectsBeforeFilter={hasProjectsBeforeFilter}
        hasActiveProjectFilter={hasActiveProjectFilter}
        workspaceEntriesByKey={workspaceEntriesByKey}
        isRefreshing={isManualRefresh && isRevalidating}
        onRefresh={handleRefresh}
        onWorkspacePress={handleWorkspacePress}
        onAddProject={handleOpenProject}
        onImportSession={handleImportSession}
        parentGestureRef={closeGestureRef}
        dragGestureHostActive={active}
        showPinnedSection={pinsPlace.inTodaysList}
        listTopComponent={top}
        listHeaderComponent={undefined}
      />
    </FolderSidebarSwitch>
  );
  return (
    <MobilePanelOverlay
      panel="agent-list"
      edgeRef={edgeRef}
      closeGesture={closeGesture}
      panelStyle={mobileSidebarInsetStyle}
    >
      <View style={toolbarBandStyle} pointerEvents="none" />
      <View
        style={[styles.sidebarContent, inlineUnistylesStyle({ padding: spacingInset })]}
        onLayout={handleMobilePanelLayout}
        pointerEvents="auto"
      >
        <WindowChromeSafeArea placement="below" />
        <SidebarPresentation
          width={mobileSidebarWidth}
          inset={spacingInset}
          height={mobileSidebarHeight}
          fontSize={theme.fontSize.base}
          statusWidth={statusWidth}
        >
          {toolbar}

          <View style={styles.workspaceSection}>
            <SidebarSkeletonReveal
              loading={isSidebarSkeletonLoading({
                isInitialLoad,
                hasActiveHostFilter,
                groupMode,
                sidebarStructure,
              })}
              skeleton={mobileSkeleton}
            >
              <ThreadSectionsFrame top={listTop.scrolling}>
                {mobileWorkspaceList}
              </ThreadSectionsFrame>
            </SidebarSkeletonReveal>
            {threadSections ? <StickyThreadSectionHeading /> : null}
          </View>

          <SidebarBottomFooter
            includeGlobalCards={placement.footerGlobals}
            includeFolderMaintenance
            onBeforeNavigate={closeSidebar}
          />
        </SidebarPresentation>
      </View>
    </MobilePanelOverlay>
  );
}

function SidebarPresentation({
  width,
  inset,
  height,
  fontSize,
  statusWidth,
  children,
}: {
  width: number;
  inset: number;
  height: number | null;
  fontSize: number;
  statusWidth: number;
  children: React.ReactNode;
}) {
  const rowMetrics = useMemo(() => ({ fontSize, statusWidth }), [fontSize, statusWidth]);
  return (
    <SidebarWidthContext.Provider value={width}>
      <SidebarHeightContext.Provider value={height}>
        <SidebarInsetContext.Provider value={inset}>
          <SidebarWorkspaceMetricsContext.Provider value={rowMetrics}>
            {children}
          </SidebarWorkspaceMetricsContext.Provider>
        </SidebarInsetContext.Provider>
      </SidebarHeightContext.Provider>
    </SidebarWidthContext.Provider>
  );
}

/**
 * The sidebar toolbar and room for the window's traffic lights when the sidebar owns that corner.
 * The desktop app reserves a row above the toolbar. A browser app window with its title bar hidden
 * keeps the toolbar at the top of the window, beside them, when its measured width leaves room for
 * the fixed controls; otherwise the reserved row is at least as tall as the browser's buttons.
 * Children are the development badge.
 */
function DesktopSidebarTopRow({
  toolbar,
  controlHeight,
  children,
}: {
  toolbar: ReactNode;
  /** The theme's sidebar control height; touch keeps its fixed target, as the toolbar does. */
  controlHeight: number;
  children: ReactNode;
}) {
  const touch = useVortonTouch();
  const hairline = useIsHairlineAffordance();
  // The same size the full-width fit uses, so both leave room for the hairline gaps.
  const buttonSize = sidebarToolbarButtonSize({ touch, controlHeight, hairline });
  const ownsTopLeft = useOwnsWindowChromeCorner("top-left");
  const windowButtons = useOwnedWindowChromeObstruction("top-left");
  const browserButtons = useWindowChromeSource() === "browser" ? windowButtons : null;
  const [toolbarWidth, setToolbarWidth] = useState<number | null>(null);
  const measure = useCallback((event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    setToolbarWidth((current) => (current === width ? current : width));
  }, []);
  const besideWindow = useMemo(
    () =>
      resolveSidebarToolbarBesideWindow({
        toolbarWidth,
        windowInset: browserButtons?.width ?? 0,
        buttonSize,
      }),
    [browserButtons?.width, toolbarWidth, buttonSize],
  );
  const activeBesideWindow = children ? null : besideWindow;
  const chromeRowStyle = useMemo(
    () => [
      styles.desktopChromeRow,
      browserButtons && browserButtons.height > HEADER_INNER_HEIGHT
        ? inlineUnistylesStyle({ height: browserButtons.height })
        : null,
    ],
    [browserButtons],
  );
  return (
    <>
      {(ownsTopLeft && !activeBesideWindow) || children ? (
        <View style={chromeRowStyle}>
          <TitlebarDragRegion />
          {children}
        </View>
      ) : (
        <TitlebarDragRegion />
      )}
      {/* Measures the toolbar's full width without adding a box or moving the drag region. */}
      <View onLayout={measure} style={styles.widthProbe} />
      <SidebarToolbarBesideWindow.Provider value={activeBesideWindow ?? NOT_BESIDE_WINDOW}>
        {toolbar}
      </SidebarToolbarBesideWindow.Provider>
    </>
  );
}

/** The scrolling page rows and global sections end here, in the list's content coordinates. */
function reportScrollingTopBlock(event: LayoutChangeEvent) {
  const { y, height } = event.nativeEvent.layout;
  reportSidebarTopBlockEnd(y + height);
}

function DesktopSidebar({
  theme,
  statusWidth,
  workspaceGroups,
  projectIconTargets,
  pinnedGroups,
  projects,
  hasProjectsBeforeFilter,
  hasActiveProjectFilter,
  workspaceEntriesByKey,
  isInitialLoad,
  isRevalidating,
  isManualRefresh,
  groupMode,
  sidebarStructure,
  collapsedProjectKeys,
  shortcutIndexByWorkspaceKey,
  toggleProjectCollapsed,
  handleRefresh,
  handleOpenProject,
  handleImportSession,
  handleSettings,
  labels,
  handleAddHost,
  handleOpenHostSettings,
  insetsTop,
  active,
}: DesktopSidebarProps) {
  const ownsTopLeft = useOwnsWindowChromeCorner("top-left");
  const docked = useIsDockedChrome();
  const hasActiveHostFilter = useSidebarViewStore((state) => state.hostFilters.length > 0);
  const sidebarWidth = usePanelStore((state) => state.sidebarWidth);
  const rowMode = useWorkspaceRowMode();
  const titleFontSize = theme.fontSize.base;
  const resizePresentationWidth = useCallback(
    (width: number) => sidebarWidthDuringResize(width, titleFontSize, rowMode, statusWidth),
    [rowMode, statusWidth, titleFontSize],
  );
  const { sidebarCompact: savedCompact, sidebarNarrow: narrow } = useResponsiveSidebar();
  const [measuredWidth, setMeasuredWidth] = useState(() => resizePresentationWidth(sidebarWidth));
  const [resizePressed, setResizePressed] = useState(false);
  const setCompact = usePanelStore((state) => state.setSidebarCompact);
  const expandSidebar = useCallback(() => {
    setCompact(false);
  }, [setCompact]);
  const showAllProjects = useSidebarViewStore((state) => state.clearProjectFilters);
  // "Show project in sidebar" does what the project row's Focus button does, then expands
  // the sidebar so the focused view is visible.
  const selectRailProject = useCallback(
    (key: string) => {
      focusSidebarProject(key);
      setCompact(false);
    },
    [setCompact],
  );
  const setSidebarWidth = usePanelStore((state) => state.setSidebarWidth);
  const { width: windowWidth } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const viewportWidth = windowWidth - insets.left - insets.right;
  const expandedSidebarWidth = resolveDesktopSidebarWidth({
    requestedWidth: sidebarWidth,
    viewportWidth,
    compact: savedCompact,
    narrow,
    hasTopLeftWindowControls: ownsTopLeft,
  });
  // A narrow window can leave an expanded sidebar no room for its controls; it shows the rail.
  const railForWidth = resolveDesktopSidebarCompact({
    savedCompact,
    expandedWidth: expandedSidebarWidth,
  });
  const visibleSidebarWidth =
    railForWidth && !savedCompact
      ? resolveDesktopSidebarWidth({
          requestedWidth: sidebarWidth,
          viewportWidth,
          compact: true,
          hasTopLeftWindowControls: ownsTopLeft,
        })
      : expandedSidebarWidth;
  const compact = resizePressed ? measuredWidth <= 96 : railForWidth;
  const canExpand = desktopSidebarHasRoomToExpand({
    requestedWidth: sidebarWidth,
    viewportWidth,
    narrow,
    hasTopLeftWindowControls: ownsTopLeft,
  });
  // The footer moves into the docked lower box; the parts and their order stay the same.
  const placement = useSidebarGlobalsPlacement();
  const pinsPlace = useSidebarPinsPlace(sidebarStructure, groupMode);
  const twoPanel = resolveDesktopSidebarPanels({ docked, compact, homePanel: true }).length === 2;

  const startWidthRef = useRef(visibleSidebarWidth);
  const resizeWidth = useSharedValue(visibleSidebarWidth);
  const showResizeGrip = useCallback(() => setResizePressed(true), []);
  const hideResizeGrip = useCallback(() => setResizePressed(false), []);

  useEffect(() => {
    resizeWidth.value = visibleSidebarWidth;
  }, [resizeWidth, visibleSidebarWidth]);

  const beginPointerResize = useCallback(() => {
    const initialWidth = visibleSidebarWidth;
    let nextWidth = initialWidth;
    return {
      move: (delta: number) => {
        nextWidth = resolveDesktopSidebarWidth({
          requestedWidth: initialWidth + delta,
          viewportWidth,
        });
        resizeWidth.value = nextWidth;
        setMeasuredWidth(resizePresentationWidth(nextWidth));
      },
      finish: () => setSidebarWidth(nextWidth),
    };
  }, [visibleSidebarWidth, viewportWidth, resizePresentationWidth, resizeWidth, setSidebarWidth]);
  const handlePointerResize = usePointerResize({
    direction: "horizontal",
    begin: beginPointerResize,
    onDraggingChange: setResizePressed,
  });

  const resizeGesture = useMemo(
    () =>
      Gesture.Pan()
        .hitSlop({ left: 8, right: 8, top: 0, bottom: 0 })
        .onBegin(() => {
          scheduleOnRN(showResizeGrip);
        })
        // Horizontal intent only, so a finger dragging down the touch grip scrolls
        // the workspace list instead of resizing. Anchoring the start width to the
        // activation translation keeps the extra threshold from jumping the edge.
        .activeOffsetX([-SIDEBAR_RESIZE_ACTIVATION_OFFSET, SIDEBAR_RESIZE_ACTIVATION_OFFSET])
        .failOffsetY([-SIDEBAR_RESIZE_FAIL_OFFSET, SIDEBAR_RESIZE_FAIL_OFFSET])
        .onStart((event) => {
          startWidthRef.current = visibleSidebarWidth - event.translationX;
          resizeWidth.value = visibleSidebarWidth;
        })
        .onUpdate((event) => {
          // Dragging right (positive translationX) increases width
          const newWidth = startWidthRef.current + event.translationX;
          resizeWidth.value = resolveDesktopSidebarWidth({
            requestedWidth: newWidth,
            viewportWidth,
          });
        })
        .onEnd(() => {
          runOnJS(setSidebarWidth)(resizeWidth.value);
        })
        .onFinalize(() => {
          scheduleOnRN(hideResizeGrip);
        }),
    [
      hideResizeGrip,
      resizeWidth,
      setSidebarWidth,
      showResizeGrip,
      viewportWidth,
      visibleSidebarWidth,
    ],
  );

  const resizeAnimatedStyle = useAnimatedStyle(() => ({
    width: resizeWidth.value,
  }));

  const desktopSidebarStyle = useMemo(
    () => [
      staticStyles.desktopSidebar,
      docked && staticStyles.desktopSidebarDocked,
      !active && staticStyles.desktopSidebarHidden,
      resizeAnimatedStyle,
    ],
    [active, docked, resizeAnimatedStyle],
  );
  const {
    inset: spacingInset,
    onLayout: onPanelLayout,
    setCompact: reportCompact,
  } = useSidebarSpacing();
  const [desktopSidebarHeight, setDesktopSidebarHeight] = useState<number | null>(null);
  const handleDesktopPanelLayout = useCallback(
    (event: LayoutChangeEvent) => {
      onPanelLayout(event);
      const next = Math.round(event.nativeEvent.layout.height);
      if (next > 0) setDesktopSidebarHeight((current) => (current === next ? current : next));
    },
    [onPanelLayout],
  );
  useLayoutEffect(() => reportCompact(compact), [compact, reportCompact]);
  const desktopSidebarBorderStyle = useMemo(
    () =>
      // Docked: a flush column closed by a 1px line. Expanded, it holds two boxes on the thread
      // shade; the collapsed rail is one panel in the sidebar tone.
      docked
        ? [
            compact ? styles.dockedRail : styles.dockedColumn,
            inlineUnistylesStyle({ paddingTop: insetsTop + (compact ? 0 : DOCKED_SIDEBAR_GAP) }),
          ]
        : [
            floatingPanelStyles.surface,
            inlineUnistylesStyle({
              flex: 1,
              padding: compact ? 0 : spacingInset,
              paddingTop: insetsTop + (compact ? 0 : panelHeaderInset(spacingInset)),
            }),
          ],
    [docked, insetsTop, compact, spacingInset],
  );

  const toolbar = useMemo(
    () => (
      <SidebarToolbar
        rail={compact}
        onExpand={expandSidebar}
        theme={theme}
        handleOpenProject={handleOpenProject}
        handleImportSession={handleImportSession}
        handleSettings={handleSettings}
        labels={labels}
        handleAddHost={handleAddHost}
        handleOpenHostSettings={handleOpenHostSettings}
      />
    ),
    [
      compact,
      expandSidebar,
      theme,
      handleOpenProject,
      handleImportSession,
      handleSettings,
      labels,
      handleAddHost,
      handleOpenHostSettings,
    ],
  );
  const railFooter = useMemo(
    () => cloneElement(toolbar, { rail: true, railFooter: true }),
    [toolbar],
  );
  const measureSidebar = useCallback(
    (event: LayoutChangeEvent) =>
      setMeasuredWidth(resizePresentationWidth(event.nativeEvent.layout.width)),
    [resizePresentationWidth],
  );
  const devBadge = DEV_BUILD_LABEL ? (
    <View
      pointerEvents="none"
      style={styles.devBuildBadge}
      testID="dev-build-label"
      accessibilityLabel={`Development build: ${DEV_BUILD_LABEL}`}
    >
      <GitBranch size={12} color={theme.colors.accentForeground} />
      <Text numberOfLines={1} ellipsizeMode="tail" style={styles.devBuildBadgeText}>
        {DEV_BUILD_LABEL}
      </Text>
    </View>
  ) : null;
  const desktopNavigation = useMemo(() => {
    if (placement.fixedPanel) return undefined;
    if (placement.footerGlobals) return <SidebarNavRows style={styles.scrollingNavGroup} />;
    return (
      <>
        <View
          style={[styles.scrollingNavGroup, styles.scrollingNavGroupFlushBottom]}
          onLayout={reportScrollingTopBlock}
          testID="home-globals-panel"
        >
          <SidebarNavRows />
          <SidebarGlobalCards />
        </View>
        <ThreadSectionHeading />
      </>
    );
  }, [placement.fixedPanel, placement.footerGlobals]);
  // Clear the scrolling top-block boundary whenever this floating layout leaves or collapses.
  const tracksScrollingTopBlock = !placement.fixedPanel && !placement.footerGlobals;
  useEffect(() => {
    if (!tracksScrollingTopBlock || compact) reportSidebarTopBlockEnd(0);
  }, [compact, tracksScrollingTopBlock]);
  const listTop = useSidebarListTop({
    place: pinsPlace,
    groupMode,
    navigation: desktopNavigation,
  });
  const sidebarTop = (
    <View style={styles.sidebarDragArea}>
      <DesktopSidebarTopRow toolbar={toolbar} controlHeight={theme.shape.sidebarControlHeight}>
        {devBadge}
      </DesktopSidebarTopRow>
      {placement.fixedPanel ? (
        <View style={styles.homePanel} testID="home-globals-panel">
          <SidebarNavRows />
          <SidebarGlobalCards />
          {twoPanel ? null : <SidebarSeparator edge="bottom" testID="home-globals-divider" />}
        </View>
      ) : null}
      {hasActiveProjectFilter ? (
        <View style={styles.sidebarModeRow}>
          <Button variant="ghost" size="sm" onPress={showAllProjects}>
            All projects
          </Button>
        </View>
      ) : null}
    </View>
  );
  const desktopSkeleton = (
    <>
      {desktopNavigation}
      <SidebarAgentListSkeleton />
    </>
  );
  const desktopWorkspaceList = (top: ReactElement | undefined) => (
    <FolderSidebarSwitch
      structure={sidebarStructure}
      groupMode={groupMode}
      workspaceEntries={workspaceEntriesByKey}
      projects={projects}
      listTopComponent={top}
    >
      <SidebarWorkspaceList
        collapsedProjectKeys={collapsedProjectKeys}
        onToggleProjectCollapsed={toggleProjectCollapsed}
        shortcutIndexByWorkspaceKey={shortcutIndexByWorkspaceKey}
        groupMode={groupMode}
        workspaceGroups={workspaceGroups}
        projectIconTargets={projectIconTargets}
        pinnedGroups={pinnedGroups}
        projects={projects}
        hasProjectsBeforeFilter={hasProjectsBeforeFilter}
        hasActiveProjectFilter={hasActiveProjectFilter}
        workspaceEntriesByKey={workspaceEntriesByKey}
        isRefreshing={isManualRefresh && isRevalidating}
        onRefresh={handleRefresh}
        onAddProject={handleOpenProject}
        onImportSession={handleImportSession}
        showPinnedSection={pinsPlace.inTodaysList}
        listTopComponent={top}
        listHeaderComponent={undefined}
      />
    </FolderSidebarSwitch>
  );
  const desktopWorkspaceSection = (
    <View style={styles.workspaceSection}>
      {listTop.still}
      <SidebarSkeletonReveal
        loading={isSidebarSkeletonLoading({
          isInitialLoad,
          hasActiveHostFilter,
          groupMode,
          sidebarStructure,
        })}
        skeleton={desktopSkeleton}
      >
        <ThreadSectionsFrame top={listTop.scrolling}>{desktopWorkspaceList}</ThreadSectionsFrame>
      </SidebarSkeletonReveal>
    </View>
  );
  return (
    <SidebarPresentation
      width={sidebarListWidth(
        resizePressed ? measuredWidth : sidebarPresentationWidth(visibleSidebarWidth),
        twoPanel,
      )}
      inset={compact ? 0 : spacingInset}
      height={desktopSidebarHeight}
      fontSize={titleFontSize}
      statusWidth={statusWidth}
    >
      <SidebarCanExpandContext.Provider value={canExpand}>
        <Animated.View
          accessibilityElementsHidden={!active}
          importantForAccessibility={active ? "auto" : "no-hide-descendants"}
          pointerEvents={active ? "auto" : "none"}
          style={desktopSidebarStyle}
          onLayout={measureSidebar}
        >
          <View
            style={desktopSidebarBorderStyle}
            onLayout={handleDesktopPanelLayout}
            testID="floating-sidebar"
          >
            {compact ? (
              <>
                {ownsTopLeft ? (
                  <View style={styles.desktopChromeRow}>
                    <TitlebarDragRegion />
                  </View>
                ) : null}
                <FolderRailSwitch
                  structure={sidebarStructure}
                  groupMode={groupMode}
                  header={toolbar}
                  footer={railFooter}
                  workspaceEntries={workspaceEntriesByKey}
                  onExpand={expandSidebar}
                >
                  <CompactProjectRail
                    header={toolbar}
                    footer={railFooter}
                    workspaceEntries={workspaceEntriesByKey}
                    projects={projects}
                    onSelectProject={selectRailProject}
                    onFocused={expandSidebar}
                  />
                </FolderRailSwitch>
              </>
            ) : (
              <DesktopSidebarSections twoPanel={twoPanel}>
                {sidebarTop}
                {desktopWorkspaceSection}
                <SidebarBottomFooter
                  surface="sidebar"
                  includeGlobalCards={placement.footerGlobals}
                  includeFolderMaintenance
                />
              </DesktopSidebarSections>
            )}

            {compact ? <SidebarBottomFooter surface="rail" /> : null}

            <SidebarResizeHandle
              edge="right"
              floating={!docked}
              onPointerDown={handlePointerResize}
              gesture={resizeGesture}
              pressed={resizePressed}
              testID="left-sidebar-resize-handle"
            />
          </View>
        </Animated.View>
      </SidebarCanExpandContext.Provider>
    </SidebarPresentation>
  );
}

/** Hairline toolbars space their framed buttons apart on pointer layouts; touch targets need no gap. */
function hairlineToolbarStyle(hairline: boolean, touch: boolean) {
  return hairline && !touch ? styles.sidebarToolbarHairline : null;
}

// Stable element so the sidebar list's listHeaderComponent prop keeps identity across
// renders (WorkspacesSectionHeader takes no props).

// Static styles for Animated.Views — must NOT use Unistyles dynamic theme to
// avoid the "Unable to find node on an unmounted component" crash when Unistyles
// tries to patch the native node that Reanimated also manages.
const staticStyles = RNStyleSheet.create({
  desktopSidebar: {
    position: "relative" as const,
    margin: SIDEBAR_OUTER_GAP,
    // Keep the gutter grip above the adjacent composited scroller for touch hit-testing.
    zIndex: 10,
  },
  desktopSidebarDocked: {
    margin: 0,
  },
  desktopSidebarHidden: {
    display: "none",
  },
});

const styles = StyleSheet.create((theme) => ({
  // The docked sidebar: two framed boxes, DOCKED_SIDEBAR_GAP apart, on the thread shade.
  dockedColumn: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.depthThread,
    padding: DOCKED_SIDEBAR_GAP,
    gap: DOCKED_SIDEBAR_GAP,
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.border,
  },
  dockedRail: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.depthWorkspace,
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.border,
  },
  narrowNavigation: { gap: 2, padding: 2 },
  narrowNavigationRow: { justifyContent: "flex-start", minHeight: 36 },
  // The same margin sits above the first button as on either side of it.
  railToolbar: { alignItems: "center", gap: 0, paddingTop: COMPACT_RAIL_MARGIN },
  mobileToolbarBand: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    backgroundColor: theme.colors.surfaceWorkspace,
    borderBottomWidth: theme.docked ? 1 : 0,
    borderBottomColor: theme.colors.divider,
  },
  sidebarContent: {
    flex: 1,
    minHeight: 0,
  },
  sidebarModeRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    paddingBottom: 4,
  },
  sidebarDragArea: {
    position: "relative",
    flexShrink: 1,
    minHeight: 0,
  },
  widthProbe: {
    height: 0,
  },
  desktopChromeRow: {
    position: "relative",
    height: HEADER_INNER_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    paddingHorizontal: theme.spacing[3],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: "transparent",
  },
  devBuildBadge: {
    maxWidth: "60%",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 2,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
  },
  devBuildBadgeText: {
    minWidth: 0,
    flexShrink: 1,
    color: theme.colors.accentForeground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  themeMenu: { paddingHorizontal: 16, paddingVertical: 8 },
  sidebarToolbar: {
    paddingHorizontal: 0,
    gap: 0,
    height: theme.shape.sidebarControlHeight + theme.spacing[1],
    paddingTop: 0,
    paddingBottom: theme.spacing[1],
    borderTopWidth: 0,
    borderBottomWidth: 0,
    borderBottomColor: "transparent",
  },
  touchToolbar: { height: SIDEBAR_TOUCH_CONTROL_HEIGHT + theme.spacing[1] },
  homeCenterMark: {
    position: "absolute",
    top: 0,
    bottom: theme.spacing[1],
    left: 0,
    right: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  homePages: { flexDirection: "row", alignItems: "center" },
  homePagesSpaced: { flexDirection: "row", alignItems: "center", gap: 4 },
  // The docked Home panel: header rows of plugins and the global lists, above the list and never
  // scrolling with it. It may shrink so the list keeps its share of a short sidebar.
  homePanel: {
    position: "relative",
    gap: 2,
    paddingTop: 4,
    paddingBottom: 6,
    flexShrink: 1,
    minHeight: 0,
  },
  scrollingNavGroup: {
    gap: 2,
    paddingTop: theme.docked ? 0 : 2,
    paddingBottom: theme.spacing[1.5],
  },
  scrollingNavGroupFlushBottom: {
    paddingBottom: 0,
  },
  // Guarantees the top workspace switcher always keeps at least 25% of vertical sidebar height.
  workspaceSection: {
    flex: 1,
    minHeight: "25%",
    minWidth: 0,
  },
  footerGap: { flex: 1 },
  footerIconRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  footerAddProjectButton: {
    minWidth: 0,
    minHeight: 32,
    width: 28,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1.5],
  },
  // Buttons sit edge to edge; their own inset spaces the glyphs.
  sidebarFooter: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1.5],
  },
  footerIconButtonHairline: {
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
  },
  sidebarToolbarHairline: {
    gap: SIDEBAR_TOOLBAR_HAIRLINE_GAP,
  },
  footerIconButton: {
    borderRadius: theme.shape.controlRadius,
    width: theme.shape.sidebarControlHeight,
    height: theme.shape.sidebarControlHeight,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[1],
  },
  touchIconButton: { width: SIDEBAR_TOUCH_CONTROL_HEIGHT, height: SIDEBAR_TOUCH_CONTROL_HEIGHT },
  // The rows' quiet hover and selected fills, so toolbar icons never outshine the list.
  footerIconHoverable: hoverStyle({
    backgroundColor: theme.colors.surfaceSidebarHover,
    ...rowSurface(theme.colors.surfaceSidebarHover),
  }),
  footerIconTint: hoverStyle(
    { color: theme.colors.foreground },
    { color: theme.colors.foregroundMuted },
  ),
  hoveredIconButton: {
    backgroundColor: theme.colors.surfaceSidebarHover,
    borderRadius: theme.shape.controlRadius,
  },
  activeIconButton: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
    ...rowSurface(theme.colors.surfaceSidebarSelected),
    borderRadius: theme.shape.controlRadius,
  },
  toolbarIconWrap: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  scrolledFadeSlot: {
    flexShrink: 0,
    _web: {
      transition: `opacity ${TOOLBAR_SCROLL_FADE_MS}ms ease-out`,
    },
  },
  scrolledFadeHidden: {
    opacity: 0,
  },
  scrolledFadeVisible: {
    opacity: 1,
  },
  toolbarStateCutout: {
    position: "absolute",
    right: -3,
    bottom: -2,
    padding: 1.5,
    borderRadius: theme.borderRadius.full,
    ...followRowSurface(theme.colors.surfaceSidebar),
  },
  toolbarStateDot: {
    width: 6,
    height: 6,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foregroundMuted,
  },
  toolbarStateSuccess: { backgroundColor: theme.colors.statusSuccess },
  toolbarStateWarning: { backgroundColor: theme.colors.statusWarning },
  toolbarStateError: { backgroundColor: theme.colors.statusDanger },
  tooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));

function SidebarThemePicker() {
  const { selectItem } = useMenuContext("SidebarThemePicker");
  const selectTheme = useCallback((action: () => void) => selectItem(action, false), [selectItem]);
  return <ThemePreviewGrid compact selectTheme={selectTheme} />;
}
