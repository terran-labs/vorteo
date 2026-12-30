import { memo, useCallback, useMemo } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { Check, MessageCircleCheck, Search, SquarePen } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsRawWindowNarrowerThan } from "@/appearance/interface-geometry";
import { useIsDockedChrome } from "@/appearance/shape";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { QuestionsBubbleIcon } from "@/components/sidebar/questions-bubble-icon";
import { useMakeFactoryForeman } from "@/components/sidebar/use-make-factory-foreman";
import { useSendToFactory } from "@/components/sidebar/use-send-to-factory";
import { TerminalProfileIcon } from "@/components/terminal-profile-icon";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import {
  extraMutedIconColorMapping,
  iconButtonChromeGlyphSize,
  mutedIconColorMapping,
} from "@/components/ui/icon-button-chrome";
import { useFilePanelOpenWithMenu } from "@/file-panels";
import { requestGlobalQuestionsModal } from "@/open-questions/focus-request";
import { useGlobalQuestionsSummary } from "@/open-questions/global-card";
import type { FilePanelOpenWithMenu } from "@/file-panels";
import {
  buildWorkspaceTabMenuEntries,
  type WorkspaceTabMenuEntry,
  type WorkspaceTabMenuLabels,
} from "@/screens/workspace/workspace-tab-menu";
import {
  WorkspaceTabIcon,
  WorkspaceTabPresentationResolver,
  type WorkspaceTabPresentation,
} from "@/screens/workspace/workspace-tab-presentation";
import { MobileTabTrailingAccessory } from "@/screens/workspace/workspace-tab-trailing-accessory";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import type { Theme } from "@/styles/theme";
import type { ShortcutKey } from "@/utils/format-shortcut";

/** Minimum raw viewport width before showing Search and Questions buttons in the mobile toolbar. */
const MOBILE_HEADER_QUICK_ACTIONS_MIN_WIDTH = 460;
const NO_SHORTCUT: ShortcutKey[] = [];

const ThemedCheck = withUnistyles(Check);
const ThemedSearch = withUnistyles(Search);
const ThemedMessageCircleCheck = withUnistyles(MessageCircleCheck);
const ThemedQuestionsBubble = withUnistyles(QuestionsBubbleIcon);
const ThemedSquarePen = withUnistyles(SquarePen);

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const MENU_NEW_THREAD_ICON = <ThemedSquarePen size={16} uniProps={mutedColorMapping} />;
const MENU_NEW_TERMINAL_ICON = <TerminalProfileIcon iconKey={undefined} size={16} />;

/**
 * Search and Questions icon buttons placed before ⋮ in the phone-style top toolbar when the screen
 * has enough width (such as Galaxy Fold cover/portrait or narrow desktop windows). Standard themes
 * only; Strata keeps its docked header layout.
 */
export const MobileHeaderQuickActions = memo(function MobileHeaderQuickActions() {
  const { t } = useTranslation();
  const docked = useIsDockedChrome();
  const tooNarrow = useIsRawWindowNarrowerThan(MOBILE_HEADER_QUICK_ACTIONS_MIN_WIDTH);
  const { count: openCount, state: questionsState } = useGlobalQuestionsSummary();

  const handleOpenSearch = useCallback(() => {
    useKeyboardShortcutsStore.getState().setCommandCenterOpen(true);
  }, []);

  const handleOpenQuestions = useCallback(() => {
    requestGlobalQuestionsModal();
  }, []);

  if (docked || tooNarrow) return null;

  const glyphSize = iconButtonChromeGlyphSize("large");
  const questionsLabel =
    openCount > 0 ? t("sidebar.threads.openQuestions", { count: openCount }) : "Questions";

  return (
    <View style={styles.quickActions}>
      <HeaderToggleButton
        onPress={handleOpenSearch}
        tooltipLabel={t("common.actions.search")}
        tooltipKeys={NO_SHORTCUT}
        tooltipSide="bottom"
        testID="compact-header-search-button"
        accessibilityRole="button"
        accessibilityLabel={t("common.actions.search")}
      >
        <ThemedSearch size={glyphSize} strokeWidth={1.6} uniProps={extraMutedIconColorMapping} />
      </HeaderToggleButton>
      <HeaderToggleButton
        onPress={handleOpenQuestions}
        tooltipLabel={questionsLabel}
        tooltipKeys={NO_SHORTCUT}
        tooltipSide="bottom"
        testID="compact-header-questions-button"
        accessibilityRole="button"
        accessibilityLabel={questionsLabel}
      >
        {openCount > 0 ? (
          <ThemedQuestionsBubble
            count={openCount}
            size={glyphSize + 2}
            state={questionsState}
            uniProps={mutedIconColorMapping}
          />
        ) : (
          <ThemedMessageCircleCheck
            size={glyphSize}
            strokeWidth={1.6}
            uniProps={extraMutedIconColorMapping}
          />
        )}
      </HeaderToggleButton>
    </View>
  );
});

export interface MobileHeaderTabsMenuActions {
  onCopyResumeCommand: (agentId: string) => void;
  onCopyAgentId: (agentId: string) => void;
  onCopyTerminalId: (terminalId: string) => void;
  onCopyFilePath: (path: string) => void;
  onReloadAgent: (agentId: string) => void;
  onRenameTab: (tab: WorkspaceTabDescriptor) => void;
  onCloseTab: (tabId: string) => void;
  onCloseTabsAbove: (tabId: string) => void;
  onCloseTabsBelow: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
}

const MobileMenuTabRowItem = memo(function MobileMenuTabRowItem({
  tabId,
  presentation,
  active,
  fallbackTitle,
  menuTestIDBase,
  menuEntries,
  openWith,
  onSelect,
}: {
  tabId: string;
  presentation: WorkspaceTabPresentation;
  active: boolean;
  fallbackTitle: string;
  menuTestIDBase: string;
  menuEntries: WorkspaceTabMenuEntry[];
  openWith?: FilePanelOpenWithMenu;
  onSelect: () => void;
}) {
  const leading = useMemo(
    () => (
      <WorkspaceTabIcon presentation={presentation} active={active} size={16} backdrop="surface2" />
    ),
    [active, presentation],
  );
  const label = presentation.label.trim().length > 0 ? presentation.label : fallbackTitle;
  // When modified is false, leave trailing undefined so DropdownMenuItem draws its native Check
  // for the active tab automatically; when modified is true, show the unsaved dot beside the check.
  const trailing = useMemo(
    () =>
      presentation.modified ? (
        <View style={styles.tabStatusTrailing}>
          <View style={styles.modifiedDot} />
          {active ? <ThemedCheck size={16} uniProps={mutedColorMapping} /> : null}
        </View>
      ) : undefined,
    [active, presentation.modified],
  );
  // Keep the per-tab ⋮ actions button as a sibling outside DropdownMenuItem's Pressable so native
  // screen readers (VoiceOver/TalkBack) can reach both controls independently.
  return (
    <View style={styles.tabRow}>
      <View style={styles.tabRowMain}>
        <DropdownMenuItem
          testID={`workspace-header-tab-item-${tabId}`}
          selected={active}
          leading={leading}
          trailing={trailing}
          onSelect={onSelect}
        >
          {label}
        </DropdownMenuItem>
      </View>
      <View style={styles.tabRowActions}>
        <MobileTabTrailingAccessory
          menuTestIDBase={menuTestIDBase}
          presentationLabel={label}
          menuEntries={menuEntries}
          openWith={openWith}
        />
      </View>
    </View>
  );
});

const MobileMenuTabRow = memo(function MobileMenuTabRow({
  tab,
  tabIndex,
  tabCount,
  serverId,
  workspaceId,
  active,
  onSelect,
  tabMenuLabels,
  actions,
}: {
  tab: WorkspaceTabDescriptor;
  tabIndex: number;
  tabCount: number;
  serverId: string;
  workspaceId: string;
  active: boolean;
  onSelect: (tabKey: string) => void;
  tabMenuLabels: WorkspaceTabMenuLabels;
  actions: MobileHeaderTabsMenuActions;
}) {
  const { t } = useTranslation();
  const targetServerId =
    tab.target.kind === "agent" ? (tab.target.environment?.serverId ?? serverId) : serverId;
  const targetAgentId = tab.target.kind === "agent" ? tab.target.agentId : null;
  const sendToFactory = useSendToFactory(targetServerId, workspaceId, targetAgentId);
  const makeForeman = useMakeFactoryForeman(targetServerId, workspaceId, targetAgentId);
  const menuTestIDBase = `workspace-tab-menu-${tab.tabId}`;
  const menuEntries = buildWorkspaceTabMenuEntries({
    surface: "mobile",
    onSendToFactory: sendToFactory,
    onMakeForeman: makeForeman,
    tab,
    index: tabIndex,
    tabCount,
    menuTestIDBase,
    onCopyResumeCommand: actions.onCopyResumeCommand,
    onCopyAgentId: actions.onCopyAgentId,
    onCopyTerminalId: actions.onCopyTerminalId,
    onCopyFilePath: actions.onCopyFilePath,
    onReloadAgent: actions.onReloadAgent,
    onRenameTab: actions.onRenameTab,
    onCloseTab: actions.onCloseTab,
    onCloseTabsBefore: actions.onCloseTabsAbove,
    onCloseTabsAfter: actions.onCloseTabsBelow,
    onCloseOtherTabs: actions.onCloseOtherTabs,
    labels: tabMenuLabels,
  });
  const openWith = useFilePanelOpenWithMenu(
    { serverId, workspaceId, tabId: tab.tabId },
    menuTestIDBase,
  );
  const fallbackTitle = t("sidebar.threads.untitled");
  const handleSelect = useCallback(() => {
    onSelect(tab.key);
  }, [onSelect, tab.key]);

  const renderRow = useCallback(
    (presentation: WorkspaceTabPresentation) => (
      <MobileMenuTabRowItem
        tabId={tab.tabId}
        presentation={presentation}
        active={active}
        fallbackTitle={fallbackTitle}
        menuTestIDBase={menuTestIDBase}
        menuEntries={menuEntries}
        openWith={openWith}
        onSelect={handleSelect}
      />
    ),
    [active, fallbackTitle, handleSelect, menuEntries, menuTestIDBase, openWith, tab.tabId],
  );

  return (
    <WorkspaceTabPresentationResolver tab={tab} serverId={serverId} workspaceId={workspaceId}>
      {renderRow}
    </WorkspaceTabPresentationResolver>
  );
});

/**
 * Top section of the mobile ⋮ thread actions menu on standard themes: New thread, New terminal,
 * and every open tab on its own row (preserving per-tab actions), followed by a divider separating
 * the workspace actions below.
 */
export function MobileHeaderTabsMenuSection({
  tabs,
  activeTabKey,
  serverId,
  workspaceId,
  createTerminalDisabled,
  onCreateDraftTab,
  onCreateTerminal,
  onSelectTab,
  actions,
}: {
  tabs: readonly WorkspaceTabDescriptor[];
  activeTabKey: string | null;
  serverId: string;
  workspaceId: string;
  createTerminalDisabled: boolean;
  onCreateDraftTab: () => void;
  onCreateTerminal: () => void;
  onSelectTab: (tabKey: string) => void;
  actions: MobileHeaderTabsMenuActions;
}) {
  const { t } = useTranslation();
  const tabMenuLabels = useMemo<WorkspaceTabMenuLabels>(
    () => ({
      copyResumeCommand: t("workspace.tabs.menu.copyResumeCommand"),
      copyAgentId: t("workspace.tabs.menu.copyAgentId"),
      copyTerminalId: t("workspace.tabs.menu.copyTerminalId"),
      copyFilePath: t("workspace.tabs.menu.copyFilePath"),
      rename: t("workspace.tabs.menu.rename"),
      closeAbove: t("workspace.tabs.menu.closeAbove"),
      closeBelow: t("workspace.tabs.menu.closeBelow"),
      closeLeft: t("workspace.tabs.menu.closeLeft"),
      closeRight: t("workspace.tabs.menu.closeRight"),
      closeOthers: t("workspace.tabs.menu.closeOthers"),
      reloadAgent: t("workspace.tabs.menu.reloadAgent"),
      reloadAgentTooltip: t("workspace.tabs.menu.reloadAgentTooltip"),
      close: t("workspace.tabs.menu.close"),
    }),
    [t],
  );
  return (
    <>
      <DropdownMenuItem
        testID="workspace-tab-switcher-new-agent"
        leading={MENU_NEW_THREAD_ICON}
        onSelect={onCreateDraftTab}
      >
        {t("workspace.header.actions.newAgent")}
      </DropdownMenuItem>
      <DropdownMenuItem
        testID="workspace-tab-switcher-new-terminal"
        leading={MENU_NEW_TERMINAL_ICON}
        disabled={createTerminalDisabled}
        onSelect={onCreateTerminal}
      >
        {t("workspace.header.actions.newTerminal")}
      </DropdownMenuItem>
      {tabs.map((tab, index) => (
        <MobileMenuTabRow
          key={tab.key}
          tab={tab}
          tabIndex={index}
          tabCount={tabs.length}
          serverId={serverId}
          workspaceId={workspaceId}
          active={tab.key === activeTabKey}
          onSelect={onSelectTab}
          tabMenuLabels={tabMenuLabels}
          actions={actions}
        />
      ))}
      <DropdownMenuSeparator testID="workspace-header-tabs-separator" />
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  quickActions: {
    flexDirection: "row",
    alignItems: "center",
  },
  tabRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingRight: theme.spacing[2],
  },
  tabRowMain: {
    flex: 1,
    minWidth: 0,
  },
  tabRowActions: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  tabStatusTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  modifiedDot: {
    width: 6,
    height: 6,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foregroundMuted,
  },
}));
